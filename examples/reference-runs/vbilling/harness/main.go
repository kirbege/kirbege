// Command kirbege-harness drives vBilling's REAL Stripe and Metronome destination adapters against Kirbege's
// stand-in (kirbege record), and writes vBilling's own usage ledger for `kirbege assure`.
//
// It is copied into a vBilling checkout as cmd/kirbege-harness (it uses vBilling's internal packages) and run
// under `kirbege record`, which sets KIRBEGE_RECORDER_URL. Nothing here talks to a real provider.
//
// What is vBilling's own code: event construction and IDs (usage.Event.Finalize / DeriveID), the Stripe adapter
// (meter routing, sent cache, durable delivery receipts, identifier handling, value formatting) and the Metronome
// adapter (ingest mapping, batching). What the harness supplies: the dispatcher's retry loop (vBilling re-sends a
// batch when an adapter returns a retryable error), a pre-seeded tenant→customer mapping, and a stub for Stripe's
// meter catalog (GET/POST /v1/billing/meters); usage requests go to Kirbege's recorder unchanged.
package main

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/vclusterlabs-experiments/vbilling/internal/config"
	"github.com/vclusterlabs-experiments/vbilling/internal/destinations"
	"github.com/vclusterlabs-experiments/vbilling/internal/destinations/metronome"
	"github.com/vclusterlabs-experiments/vbilling/internal/destinations/stripe"
	"github.com/vclusterlabs-experiments/vbilling/internal/kv"
	"github.com/vclusterlabs-experiments/vbilling/internal/usage"
)

var tenants = []struct{ id, cus string }{{"t-alpha", "cus_alpha0001"}, {"t-beta", "cus_beta00002"}, {"t-gamma", "cus_gamma0003"}}

// The measured usage: GPU-hours per tenant per hour of 2026-11-30, built the way vBilling's collector builds it.
func measure() []usage.Event {
	day := time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC)
	var out []usage.Event
	for ti, t := range tenants {
		for h := 0; h < 24; h++ {
			e := usage.Event{
				Tenant: t.id, Metric: usage.MetricGPUHours, Quantity: 0.25 * float64((h*7+ti*3)%9+1),
				WindowStart: day.Add(time.Duration(h) * time.Hour), WindowEnd: day.Add(time.Duration(h+1) * time.Hour),
				Region: "us-east-1", SKU: "nvidia-a100", Source: "collector",
			}
			e.Finalize()
			out = append(out, e)
		}
	}
	return out
}

// deliver is the dispatcher's loop: a retryable error re-sends the batch.
func deliver(ctx context.Context, d destinations.Destination, events []usage.Event) {
	for attempt := 1; ; attempt++ {
		err := d.SendEvents(ctx, events)
		if err == nil {
			return
		}
		if destinations.IsPermanent(err) || attempt == 6 {
			log.Fatalf("%s: delivery failed after %d attempts: %v", d.Name(), attempt, err)
		}
		log.Printf("%s: attempt %d failed (%v); retrying the batch", d.Name(), attempt, err)
	}
}

func control(recorder, path string, body any) {
	b, _ := json.Marshal(body)
	res, err := http.Post(recorder+path, "application/json", strings.NewReader(string(b)))
	if err != nil || res.StatusCode >= 300 {
		log.Fatalf("recorder control %s: %v %v", path, err, res)
	}
	res.Body.Close()
}

// stripeFront answers Stripe's meter catalog itself and forwards everything else to the recorder.
func stripeFront(recorder string) *httptest.Server {
	target, _ := url.Parse(recorder)
	proxy := httputil.NewSingleHostReverseProxy(target)
	var mu sync.Mutex
	meters := []map[string]any{}
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/billing/meters" {
			mu.Lock()
			defer mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			if r.Method == http.MethodPost {
				_ = r.ParseForm()
				m := map[string]any{
					"id": fmt.Sprintf("mtr_%d", len(meters)+1), "object": "billing.meter", "event_name": r.Form.Get("event_name"),
					"display_name": r.Form.Get("display_name"), "status": "active",
					"customer_mapping": map[string]string{"event_payload_key": "stripe_customer_id", "type": "by_id"},
					"value_settings":   map[string]string{"event_payload_key": "value"},
				}
				meters = append(meters, m)
				_ = json.NewEncoder(w).Encode(m)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"object": "list", "data": meters, "has_more": false})
			return
		}
		proxy.ServeHTTP(w, r)
	}))
}

func main() {
	provider := flag.String("provider", "stripe", "stripe or metronome")
	statePath := flag.String("state", "vbilling-state.json", "vBilling's state store (kv)")
	ledgerPath := flag.String("ledger", "ledger.csv", "where to write vBilling's usage ledger")
	phase := flag.String("phase", "outage", "outage: deliver all but t-gamma's last 6 hours, then replay and restart; recover: deliver the rest")
	flag.Parse()
	recorder := os.Getenv("KIRBEGE_RECORDER_URL")
	if recorder == "" {
		log.Fatal("run under `kirbege record`")
	}
	ctx := context.Background()
	events := measure()
	var withheld, first []usage.Event
	for _, e := range events {
		if e.Tenant == "t-gamma" && e.WindowStart.Hour() >= 18 {
			withheld = append(withheld, e)
		} else {
			first = append(first, e)
		}
	}

	state, err := kv.Open(*statePath)
	if err != nil {
		log.Fatal(err)
	}
	cfg := &config.Config{}
	var newDest func() destinations.Destination
	switch *provider {
	case "stripe":
		front := stripeFront(recorder)
		defer front.Close()
		for _, t := range tenants { // the tenant→customer mapping vBilling keeps after EnsureTenant
			_ = state.Set("cus/"+t.id, t.cus)
			_ = state.Set("tenant/"+t.cus, t.id)
		}
		newDest = func() destinations.Destination {
			return stripe.New(stripe.NewClient(front.URL, "sk_test_kirbege_stand_in", "2026-09-30.endive", 0), cfg, state)
		}
	case "metronome":
		newDest = func() destinations.Destination {
			return metronome.New(metronome.NewClient(recorder, "kirbege-stand-in-token"), cfg, state, nil)
		}
	default:
		log.Fatalf("unknown provider %q", *provider)
	}

	if *phase == "outage" {
		// Faults on the provider side, by request number in this session.
		if *provider == "stripe" {
			control(recorder, "/__kirbege/reset", map[string]any{"loseResponses": []int{5, 30}, "failRequests": []int{12, 13}})
		} else {
			control(recorder, "/__kirbege/reset", map[string]any{"loseResponses": []int{1}, "failRequests": []int{2}})
		}
		d := newDest()
		deliver(ctx, d, first)
		deliver(ctx, d, first) // a replay of the ledger
		deliver(ctx, newDest(), first) // a restart: fresh caches, the same durable state, replayed again
		log.Printf("%s: delivered %d events; %d of t-gamma's withheld (the job stopped)", *provider, len(first), len(withheld))
	} else {
		d := newDest() // the job is back
		deliver(ctx, d, withheld)
		deliver(ctx, d, events) // and replays the whole day
		log.Printf("%s: delivered the %d withheld events and replayed the day", *provider, len(withheld))
	}

	// vBilling's ledger: every event it measured, with the identifier it sends.
	f, err := os.Create(*ledgerPath)
	if err != nil {
		log.Fatal(err)
	}
	w := csv.NewWriter(f)
	_ = w.Write([]string{"id", "customer", "quantity", "timestamp", "tenant"})
	cus := map[string]string{}
	for _, t := range tenants {
		cus[t.id] = t.cus
	}
	for _, e := range events {
		customer := e.Tenant // Metronome: the ingest alias
		if *provider == "stripe" {
			customer = cus[e.Tenant]
		}
		_ = w.Write([]string{e.ID, customer, stripe.FormatValue(e.Quantity), e.WindowStart.Format(time.RFC3339), e.Tenant})
	}
	w.Flush()
	if err := f.Close(); err != nil {
		log.Fatal(err)
	}
}
