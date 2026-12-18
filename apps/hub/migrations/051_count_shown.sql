-- A finding that is not confirmed, where the provider's count is known to be wrong all the same (core countShown): what is
-- not known is what the invoice makes of it. Its usage can be sent again, or cancelled, before the invoice closes.
alter table discrepancies add column count_shown boolean not null default false;
