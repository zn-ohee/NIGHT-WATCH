# Night Watch — Real-Time Banking Fraud Rule Engine

Backend service for **RUET CSE Fest 2K27 — Byte City AI Hackathon (Mission 01: Night Watch)**.

## Tech Stack
- **Runtime:** Node.js (>= 20)
- **Framework:** Express.js
- **State Management:** Isolated per-session in-memory state with deterministic sequence ordering and atomic balance ledger (no external DB needed; zero network round-trip latency during 1500ms gap timeouts and 30-request rush-hour bursts)

## Endpoints
- `GET /health` — Returns HTTP `200` with `{"status":"ok"}`
- `POST /decide` — Processes every Night Watch event synchronously and deterministically

## Setup & Run
```bash
npm install
npm start
```

Run tests:
```bash
npm test
```

## AI Tools Used
- Antigravity
- Gemini
