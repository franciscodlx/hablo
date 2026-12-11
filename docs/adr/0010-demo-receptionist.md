# ADR 0010 — A built-in demo receptionist to call

- Status: accepted
- Date: 2026-12-10

## Context

A demo (and the judges' tests) needs someone for Hablo to call. Calling real businesses for a demo is not
acceptable, and asking judges to provide a second phone is friction.

## Decision

Hablo ships with **Maya, the receptionist of the fictional Sunrise Family Clinic**: a third session kind
(`receptionist`) with its own prompt (open slots, booking rules, confirmation codes) and only `end_call`.

- In `OUTBOUND_MODE=demo`, a second Twilio number points to `POST /twilio/receptionist`, and every mission
  is dialed to it. Two AI agents then talk over the real phone network: Hablo in the mission language,
  Maya answering in the language she hears.
- In `simulated` mode, the simulated phone network runs Maya in-process
  (`CallDesk.openLocalReceptionist`) while Hablo's side goes through the real webhook and relay socket.

## Consequences

- The full flow (intake → outbound call → outcome) is demonstrable for free (`pnpm demo`), and with
  real voices for about the cost of two short calls.
