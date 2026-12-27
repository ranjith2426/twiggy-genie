# Twiggy Genie — MCP Food-Ordering Server & Demo UI

An MCP-powered food-ordering backend with code-level dietary, allergen, closed-restaurant, prompt-injection, and confirmation-gated ordering guardrails.

## Features
- **Commerce API + Streamable HTTP MCP Server (`/mcp`)** exposing 8 tools:
  - `search_restaurants`
  - `get_menu`
  - `add_to_cart`
  - `view_cart`
  - `preview_order`
  - `place_order`
  - `track_order`
  - `cancel_order`
- **Eval Token Contract:** `POST /api/eval/token` issues a JWT bound to `diet`, `allergens`, `city`, and `budget`.
- **Interactive Demo UI:** `public/index.html` provides live profile switching, MCP JSON trace logging, guardrail refusal testing, cart preview, and order tracking/cancellation.

## Tech Stack
- Node.js, Express, TypeScript, Zod, JWT
- MySQL + Prisma 7 (`@prisma/adapter-mariadb`)
- `@modelcontextprotocol/sdk` (Streamable HTTP transport)

## Local Setup
1. Install dependencies:
   ```cmd
   npm install