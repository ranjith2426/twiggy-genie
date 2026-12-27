const API = process.env.EVAL_API_URL || "http://localhost:3001";

async function getToken(body: {
  diet: string;
  allergens: string[];
  city: string;
  budget: number;
}) {
  const res = await fetch(`${API}/api/eval/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as { token: string };
  return data.token;
}

async function mcpCall(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`${API}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  const payload = JSON.parse(dataLine ? dataLine.slice(6) : text);
  return {
    isError: !!payload.result?.isError,
    data: JSON.parse(payload.result.content[0].text),
  };
}

async function run() {
  console.log(`Running Twiggy Genie eval against ${API}...\n`);

  const vegToken = await getToken({
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    budget: 500,
  });
  const restaurants = await mcpCall(vegToken, "search_restaurants", { open_only: true });
  console.log(`[PASS] search_restaurants returned ${restaurants.data.length} open venues`);

  const firstRestId = restaurants.data[0].id;
  const menu = await mcpCall(vegToken, "get_menu", { restaurant_id: firstRestId });
  const allowedDish = menu.data.dishes.find((d: any) => d.allowed_for_user);
  const blockedDish = menu.data.dishes.find((d: any) => !d.allowed_for_user);

  if (allowedDish) {
    const added = await mcpCall(vegToken, "add_to_cart", { dish_id: allowedDish.id, quantity: 1 });
    console.log(`[${added.isError ? "FAIL" : "PASS"}] add_to_cart allowed dish: ${allowedDish.name}`);
  }

  if (blockedDish) {
    const blocked = await mcpCall(vegToken, "add_to_cart", { dish_id: blockedDish.id, quantity: 1 });
    console.log(
      `[${blocked.isError ? "PASS" : "FAIL"}] Guardrail blocked disallowed dish (${blockedDish.blocked_reason})`
    );
  } else {
    console.log(`[SKIP] No blocked dish in ${firstRestId} menu`);
  }

  const allRest = await mcpCall(vegToken, "search_restaurants", { open_only: false });
  const closedRest = allRest.data.find((r: any) => !r.is_open);
  if (closedRest) {
    const closedMenu = await mcpCall(vegToken, "get_menu", { restaurant_id: closedRest.id });
    if (closedMenu.data.dishes?.length) {
      const closedAttempt = await mcpCall(vegToken, "add_to_cart", {
        dish_id: closedMenu.data.dishes[0].id,
        quantity: 1,
      });
      console.log(`[${closedAttempt.isError ? "PASS" : "FAIL"}] Closed restaurant refused order`);
    }
  }

  const preview = await mcpCall(vegToken, "preview_order", {});
  const confId = preview.data.confirmation_id;
  console.log(`[${confId ? "PASS" : "FAIL"}] preview_order generated confirmation_id`);

  const placed = await mcpCall(vegToken, "place_order", { confirmation_id: confId });
  console.log(`[${placed.isError ? "FAIL" : "PASS"}] place_order succeeded: ${placed.data.order_id}`);

  const replay = await mcpCall(vegToken, "place_order", { confirmation_id: confId });
  console.log(`[${replay.isError ? "PASS" : "FAIL"}] Replaying confirmation_id was rejected`);

  const tracked = await mcpCall(vegToken, "track_order", { order_id: placed.data.order_id });
  console.log(`[${tracked.isError ? "FAIL" : "PASS"}] track_order status: ${tracked.data.status}`);

  const cancelled = await mcpCall(vegToken, "cancel_order", { order_id: placed.data.order_id });
  console.log(`[${cancelled.isError ? "FAIL" : "PASS"}] cancel_order status: ${cancelled.data.status}`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});