// k6 load test: N leads text the demo number at the same moment (default 100).
// Run against a local stack with mock providers (see docs/RUNBOOK.md "Load test"):
//   docker run --rm -i -e RUN_ID=$RUN_ID -e API_URL=http://host.docker.internal:4000 \
//     grafana/k6 run - < tools/load/leads.js
// k6 measures webhook acceptance; tools/load/report.sql measures time to first AI reply.
import http from "k6/http";
import { check } from "k6";

const LEADS = Number(__ENV.LEADS || 100);
const API_URL = __ENV.API_URL || "http://host.docker.internal:4000";
const RUN_ID = __ENV.RUN_ID || String(Date.now());
const TO = __ENV.TO || "+15125550100"; // the seeded demo tenant's number

export const options = {
  scenarios: {
    burst: { executor: "per-vu-iterations", vus: LEADS, iterations: 1, maxDuration: "2m" },
  },
  thresholds: {
    http_req_failed: ["rate==0"],
    http_req_duration: ["p(95)<2000"],
  },
};

export default function () {
  // Fictional 555-01xx-style numbers, unique per lead and per run.
  const n = String((Number(RUN_ID.slice(-3)) * 1000 + __VU) % 10000).padStart(4, "0");
  const from = `+1737555${n}`;
  const res = http.post(
    `${API_URL}/webhooks/mock/inbound`,
    JSON.stringify({
      id: `load-${RUN_ID}-${__VU}`,
      channel: "sms",
      from,
      to: TO,
      body: `Hi, I want to buy a house in Austin (load ${RUN_ID})`,
    }),
    { headers: { "content-type": "application/json" } },
  );
  check(res, { accepted: (r) => r.status >= 200 && r.status < 300 });
}
