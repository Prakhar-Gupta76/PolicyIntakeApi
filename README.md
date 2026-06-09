# PolicyIntakeAPI

Backend repo 1. Receives frontend policy applications and calls `RiskAssessmentAPI`.

Run:

```powershell
node server.js
```

Default endpoint:

```text
POST http://localhost:4001/api/policy-applications
```

Logs:

- `api_logs`: inbound policy application requests
- `third_party_api_logs`: outbound calls to `RiskAssessmentAPI`
