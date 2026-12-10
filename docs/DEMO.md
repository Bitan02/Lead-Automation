# Demo script (about 5 minutes)

A walkthrough for showing the product. Everything runs locally with mock providers: no Twilio,
calendar, CRM or LLM account needed. With a real model key the AI turns are live; see
[RUNBOOK → Choosing a model](RUNBOOK.md#choosing-a-model).

## Setup (once, about 3 minutes)

```powershell
pnpm install
Copy-Item .env.example .env   # set BETTER_AUTH_SECRET and ENCRYPTION_KEYS (see the comments)
pnpm infra:up                 # Postgres, Redis, Mailpit in Docker
pnpm db:migrate
pnpm db:seed                  # the demo business "Acme Realty"
pnpm db:seed:demo             # optional: 30 days of sample leads for the inbox and analytics
pnpm dev                      # web :3000, api :4000, worker :4100
```

Sign in at http://localhost:3000 as `owner@acme-realty.test` / `acme-demo-password` (local only).

`db:seed:demo` adds made-up history: about 100 leads with `@sample.invalid` emails. It's there so
the dashboard isn't empty; the [measured results](../README.md#measured-results) come from
the eval suite and load test, not from this data. Run it once; running it again does nothing.

## 1. The problem (30 s)

"A lead who waits more than a few minutes for a reply usually goes to the next agency. Small
businesses can't answer every form and text in under a minute, at 11 pm or on a Sunday. This answers
every lead in seconds, asks the owner's qualifying questions, books a call into their calendar and
hands off to a person when it should."

## 2. Analytics (45 s): open **Analytics**

- **Median first reply** in seconds and the share answered within 60 s.
- The **funnel**: leads → replied → qualified → booked.
- **Handed to staff**, by reason: legal questions, things the AI couldn't answer, people who asked
  for a human. The AI is built to step back, not to bluff.

## 3. A lead texts in, live (90 s)

Keep the **Inbox** open, then send a text as a new lead:

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:4000/webhooks/mock/inbound -ContentType 'application/json' -Body '{"id":"demo-1","channel":"sms","from":"+15125550199","to":"+15125550100","body":"Hi! Looking to buy in Round Rock, budget around 500k, moving in 2 months"}'
```

- The conversation appears at the top of the inbox in real time (server-sent events), and the AI
  reply follows a few seconds later.
- The AI saved what the lead said (area, budget, timeline), saw that every required question was
  answered, and offered three real times from the calendar.
- Reply as the lead (same command with a new `id` and `"body":"The first one works"`): it books
  the time the lead picked, and only that one.

## 4. Why it did that (60 s): the **AI reasoning** panel

For each AI turn: what triggered it, stage before and after, confidence, model, time, and every
tool call with its input and output (`update_lead_fields`, `mark_qualified`,
`get_available_slots`, `book_appointment`). Point out:

- The model can only _propose_: code checks every booking, stage change and disqualification
  against the business's rules.
- Replies are checked before sending: no invented prices or times, no prompt leaks, length limits
  per channel.

## 5. A person takes over (45 s)

Open a conversation marked **Needs a person**, or click **Take over** on any conversation and type
a reply. The AI stops replying in that conversation until staff hands it back.

## 6. The owner sets it up without code (45 s): **Settings**

- **Qualification:** the questions, answer types, and which answers rule a lead out (here: budget
  under $100k).
- **Booking:** meeting length, working hours, buffers, notice.
- **Knowledge:** what the AI may answer from (services, fees, office hours).
- **Test chat:** talk to the AI as a lead without messaging anyone or touching the calendar.

## 7. How do we know it works? (30 s)

Show the [measured results](../README.md#measured-results): 42 scripted conversations run against
the real model (39/42 on Gemini 3.5 Flash-Lite, 0 safety violations), and a load test of 100 leads
texting at the same moment.

## Resetting the demo

```powershell
docker compose -f infra/docker-compose.yml down -v   # deletes ALL local data
```

Then rerun the setup steps from `pnpm infra:up`.
