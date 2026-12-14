-- Recovered money needs a document: the provider's invoice, invoice item or credit note that billed it or paid it
-- back. Revenue billed after all and credits count as recovered only with one; older records without it are shown
-- apart, as recorded but not evidenced. Corrected usage (sent before the invoice closed) needs none: the invoice
-- itself bills it.
alter table discrepancies add column recovered_ref text check (recovered_ref is null or length(recovered_ref) between 3 and 200);
