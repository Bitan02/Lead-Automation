-- Time from each load-test lead's message arriving to the AI reply being handed to the provider.
-- psql -v run="'<RUN_ID>'" -f tools/load/report.sql   (as a role that can read all tenants)
with inbound as (
  select m.conversation_id, min(m.created_at) as at
  from messages m
  where m.direction = 'in' and m.body like '%(load ' || :run || ')%'
  group by 1
), first_reply as (
  select i.conversation_id, i.at as received,
         (select min(o.updated_at) from messages o
           where o.conversation_id = i.conversation_id and o.direction = 'out' and o.author = 'ai'
             and o.status in ('sent', 'delivered')) as sent
  from inbound i
)
select count(*) as leads,
       count(sent) as replied,
       round(percentile_cont(0.50) within group (order by extract(epoch from sent - received))::numeric, 2) as p50_s,
       round(percentile_cont(0.95) within group (order by extract(epoch from sent - received))::numeric, 2) as p95_s,
       round(max(extract(epoch from sent - received))::numeric, 2) as max_s,
       count(*) filter (where sent - received <= interval '60 seconds') as within_60s
from first_reply;
