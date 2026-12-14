-- Who is looking into a finding.
alter table discrepancies add column assignee_id uuid references users(id) on delete set null;
create index discrepancies_assignee on discrepancies (project_id, assignee_id);
