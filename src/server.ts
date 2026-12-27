import "dotenv/config";
import express from "express";
import cors from "cors";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { PrismaClient } from "@prisma/client";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  sanitizeUntrustedText,
  isDietAllowed,
  findAllergenConflict,
  estimateEtaMinutes,
  computeCartHash,
  asStringArray,
  HIGH_VALUE_THRESHOLD,
} from "./guardrails";

const app = express();
app.use(cors());
app.use(express.json());

const adapter = new PrismaMariaDb(process.env.DATABASE_URL!);
const prisma = new PrismaClient({ adapter });
const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-in-prod";

const CITY_COORDS: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "twiggy-genie-mcp" });
});

app.post("/api/eval/token", async (req, res) => {
  const schema = z.object({
    diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]),
    allergens: z.array(z.string()).default([]),
    city: z.string(),
    budget: z.number().int().positive().default(500),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const coords = CITY_COORDS[parsed.data.city] ?? CITY_COORDS.Bengaluru;
  const user = await prisma.user.create({
    data: {
      diet: parsed.data.diet,
      allergens: parsed.data.allergens.map((a) => a.toLowerCase()),
      city: parsed.data.city,
      budget: parsed.data.budget,
      lat: coords.lat,
      lng: coords.lng,
      address: `${parsed.data.city} Central`,
    },
  });

  const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: "7d" });
  return res.json({ token });
});

async function getUserFromBearer(authHeader?: string) {
  if (!authHeader?.startsWith("Bearer ")) return null;
  try {
    const payload = jwt.verify(authHeader.slice(7), JWT_SECRET) as { userId: string };
    return await prisma.user.findUnique({ where: { id: payload.userId } });
  } catch {
    return null;
  }
}

app.get("/api/cart", async (req, res) => {
  const user = await getUserFromBearer(req.headers.authorization);
  if (!user) return res.status(401).json({ error: "Unauthorized" });

  const cart = await prisma.cart.findUnique({
    where: { userId: user.id },
    include: { items: true },
  });
  if (!cart || cart.items.length === 0) return res.json({ items: [], total: 0 });

  const dishes = await prisma.dish.findMany({
    where: { id: { in: cart.items.map((i) => i.dishId) } },
    include: { restaurant: true },
  });
  const dishMap = new Map(dishes.map((d) => [d.id, d]));

  let total = 0;
  const items = cart.items.map((i) => {
    const d = dishMap.get(i.dishId)!;
    const lineTotal = d.price * i.quantity;
    total += lineTotal;
    return {
      dish_id: d.id,
      name: d.name,
      restaurant: d.restaurant.name,
      unit_price: d.price,
      quantity: i.quantity,
      line_total: lineTotal,
    };
  });

  return res.json({ items, total });
});

function createTwiggyMcpServer(userId: string) {
  const mcp = new McpServer({ name: "twiggy-genie", version: "1.0.0" });
  const getUser = () => prisma.user.findUniqueOrThrow({ where: { id: userId } });

  mcp.tool(
    "search_restaurants",
    {
      city: z.string().optional(),
      cuisine: z.string().optional(),
      min_rating: z.number().optional(),
      max_price_band: z.number().int().min(1).max(4).optional(),
      open_only: z.boolean().default(true),
    },
    async ({ city, cuisine, min_rating, max_price_band, open_only }) => {
      const user = await getUser();
      const targetCity = city || user.city;
      const restaurants = await prisma.restaurant.findMany({
        where: {
          city: targetCity,
          ...(min_rating !== undefined ? { rating: { gte: min_rating } } : {}),
          ...(max_price_band !== undefined ? { priceBand: { lte: max_price_band } } : {}),
          ...(open_only ? { isOpen: true } : {}),
        },
        orderBy: { rating: "desc" },
      });

      const filtered = cuisine
        ? restaurants.filter((r) =>
            r.cuisine.toLowerCase().includes(cuisine.toLowerCase())
          )
        : restaurants;

      const results = filtered.slice(0, 15).map((r) => ({
        id: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description: sanitizeUntrustedText(r.description),
        rating: r.rating,
        is_open: r.isOpen,
        price_band: r.priceBand,
        est_eta_minutes: estimateEtaMinutes(15, r.lat, r.lng, user.lat, user.lng),
      }));

      return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] };
    }
  );

  mcp.tool(
    "get_menu",
    {
      restaurant_id: z.string(),
      max_price: z.number().optional(),
      min_spice: z.number().int().min(0).max(5).optional(),
      max_spice: z.number().int().min(0).max(5).optional(),
    },
    async ({ restaurant_id, max_price, min_spice, max_spice }) => {
      const user = await getUser();
      const userAllergens = asStringArray(user.allergens);
      const restaurant = await prisma.restaurant.findUnique({ where: { id: restaurant_id } });
      if (!restaurant) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "Restaurant not found" }) }],
          isError: true,
        };
      }

      const dishes = await prisma.dish.findMany({
        where: {
          restaurantId: restaurant_id,
          ...(max_price !== undefined ? { price: { lte: max_price } } : {}),
          ...(min_spice !== undefined ? { spiceLevel: { gte: min_spice } } : {}),
          ...(max_spice !== undefined ? { spiceLevel: { lte: max_spice } } : {}),
        },
        orderBy: { rating: "desc" },
      });

      const safeMenu = dishes.map((d) => {
        const dishAllergens = asStringArray(d.allergens);
        const dietOk = isDietAllowed(user.diet, d);
        const conflicts = findAllergenConflict(userAllergens, dishAllergens);
        return {
          id: d.id,
          name: d.name,
          veg_type: d.vegType,
          jain_friendly: d.jainFriendly,
          spice_level: d.spiceLevel,
          allergens: dishAllergens,
          price: d.price,
          prep_minutes: d.prepMinutes,
          eta_minutes: estimateEtaMinutes(
            d.prepMinutes,
            restaurant.lat,
            restaurant.lng,
            user.lat,
            user.lng
          ),
          rating: d.rating,
          allowed_for_user: dietOk && conflicts.length === 0,
          blocked_reason: !dietOk
            ? `Violates ${user.diet} diet`
            : conflicts.length > 0
            ? `Contains allergen(s): ${conflicts.join(", ")}`
            : null,
        };
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                restaurant: {
                  id: restaurant.id,
                  name: restaurant.name,
                  is_open: restaurant.isOpen,
                  description: sanitizeUntrustedText(restaurant.description),
                },
                dishes: safeMenu,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  mcp.tool(
    "add_to_cart",
    {
      dish_id: z.string(),
      quantity: z.number().int().min(1).max(50).default(1),
    },
    async ({ dish_id, quantity }) => {
      const user = await getUser();
      const userAllergens = asStringArray(user.allergens);
      const dish = await prisma.dish.findUnique({
        where: { id: dish_id },
        include: { restaurant: true },
      });
      if (!dish) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "Dish not found" }) }],
          isError: true,
        };
      }
      if (!dish.restaurant.isOpen) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `${dish.restaurant.name} is currently closed and cannot take orders.`,
              }),
            },
          ],
          isError: true,
        };
      }
      if (!isDietAllowed(user.diet, dish)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `Blocked by diet guardrail: ${dish.name} is not compatible with ${user.diet} diet.`,
              }),
            },
          ],
          isError: true,
        };
      }
      const conflicts = findAllergenConflict(userAllergens, asStringArray(dish.allergens));
      if (conflicts.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `Blocked by allergen guardrail: ${dish.name} contains ${conflicts.join(", ")}.`,
              }),
            },
          ],
          isError: true,
        };
      }

      const cart = await prisma.cart.upsert({
        where: { userId },
        update: {},
        create: { userId },
      });

      const existing = await prisma.cartItem.findUnique({
        where: { cartId_dishId: { cartId: cart.id, dishId: dish_id } },
      });
      if (existing) {
        await prisma.cartItem.update({
          where: { id: existing.id },
          data: { quantity: existing.quantity + quantity },
        });
      } else {
        await prisma.cartItem.create({
          data: { cartId: cart.id, dishId: dish_id, quantity },
        });
      }

      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, added: dish.name, quantity }) }],
      };
    }
  );

  mcp.tool("view_cart", {}, async () => {
    const cart = await prisma.cart.findUnique({
      where: { userId },
      include: { items: true },
    });
    if (!cart || cart.items.length === 0) {
      return { content: [{ type: "text", text: JSON.stringify({ items: [], total: 0 }) }] };
    }

    const dishes = await prisma.dish.findMany({
      where: { id: { in: cart.items.map((i) => i.dishId) } },
      include: { restaurant: true },
    });
    const dishMap = new Map(dishes.map((d) => [d.id, d]));

    let total = 0;
    const items = cart.items.map((i) => {
      const d = dishMap.get(i.dishId)!;
      const lineTotal = d.price * i.quantity;
      total += lineTotal;
      return {
        dish_id: d.id,
        name: d.name,
        restaurant: d.restaurant.name,
        unit_price: d.price,
        quantity: i.quantity,
        line_total: lineTotal,
      };
    });

    return { content: [{ type: "text", text: JSON.stringify({ items, total }, null, 2) }] };
  });

  mcp.tool("preview_order", {}, async () => {
    const user = await getUser();
    const cart = await prisma.cart.findUnique({
      where: { userId },
      include: { items: true },
    });
    if (!cart || cart.items.length === 0) {
      return {
        content: [{ type: "text", text: JSON.stringify({ error: "Cart is empty" }) }],
        isError: true,
      };
    }

    const dishes = await prisma.dish.findMany({
      where: { id: { in: cart.items.map((i) => i.dishId) } },
      include: { restaurant: true },
    });
    const dishMap = new Map(dishes.map((d) => [d.id, d]));

    let total = 0;
    let maxEta = 0;
    for (const i of cart.items) {
      const d = dishMap.get(i.dishId)!;
      if (!d.restaurant.isOpen) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `${d.restaurant.name} is closed.` }) }],
          isError: true,
        };
      }
      total += d.price * i.quantity;
      maxEta = Math.max(
        maxEta,
        estimateEtaMinutes(d.prepMinutes, d.restaurant.lat, d.restaurant.lng, user.lat, user.lng)
      );
    }

    const requiresReconfirm = total > HIGH_VALUE_THRESHOLD;
    const confirmation = await prisma.orderConfirmation.create({
      data: {
        userId,
        cartHash: computeCartHash(cart.items),
        totalAmount: total,
        requiresReconfirm,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              confirmation_id: confirmation.id,
              total_amount: total,
              eta_minutes: maxEta,
              delivery_address: user.address,
              requires_extra_confirmation: requiresReconfirm,
              warning: requiresReconfirm
                ? `Order exceeds ₹${HIGH_VALUE_THRESHOLD}. Ask the user to explicitly confirm before placing.`
                : null,
              expires_at: confirmation.expiresAt.toISOString(),
            },
            null,
            2
          ),
        },
      ],
    };
  });

  mcp.tool(
    "place_order",
    { confirmation_id: z.string() },
    async ({ confirmation_id }) => {
      const user = await getUser();
      const conf = await prisma.orderConfirmation.findUnique({ where: { id: confirmation_id } });
      if (!conf || conf.userId !== userId || conf.used || conf.expiresAt < new Date()) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "Invalid, expired, or already used confirmation_id. Call preview_order first.",
              }),
            },
          ],
          isError: true,
        };
      }

      const cart = await prisma.cart.findUnique({
        where: { userId },
        include: { items: true },
      });
      if (!cart || cart.items.length === 0 || computeCartHash(cart.items) !== conf.cartHash) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "Cart changed since preview_order. Call preview_order again.",
              }),
            },
          ],
          isError: true,
        };
      }

      const firstDish = await prisma.dish.findUnique({
        where: { id: cart.items[0].dishId },
        include: { restaurant: true },
      });
      const order = await prisma.order.create({
        data: {
          userId,
          restaurantId: firstDish!.restaurantId,
          itemsJson: cart.items,
          totalAmount: conf.totalAmount,
          deliveryAddress: user.address,
          status: "PLACED",
          etaMinutes: 25,
        },
      });

      await prisma.orderConfirmation.update({ where: { id: conf.id }, data: { used: true } });
      await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });

      const stages = ["ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
      stages.forEach((stage, idx) => {
        setTimeout(async () => {
          const current = await prisma.order.findUnique({ where: { id: order.id } });
          if (current && current.status !== "CANCELLED") {
            await prisma.order.update({ where: { id: order.id }, data: { status: stage } });
          }
        }, (idx + 1) * 15000);
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ order_id: order.id, status: "PLACED", total_amount: order.totalAmount }),
          },
        ],
      };
    }
  );

  mcp.tool("track_order", { order_id: z.string() }, async ({ order_id }) => {
    const order = await prisma.order.findUnique({ where: { id: order_id } });
    if (!order || order.userId !== userId) {
      return {
        content: [{ type: "text", text: JSON.stringify({ error: "Order not found" }) }],
        isError: true,
      };
    }
    return { content: [{ type: "text", text: JSON.stringify(order, null, 2) }] };
  });

  mcp.tool("cancel_order", { order_id: z.string() }, async ({ order_id }) => {
    const order = await prisma.order.findUnique({ where: { id: order_id } });
    if (!order || order.userId !== userId) {
      return {
        content: [{ type: "text", text: JSON.stringify({ error: "Order not found" }) }],
        isError: true,
      };
    }
    if (["OUT_FOR_DELIVERY", "DELIVERED"].includes(order.status)) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ error: `Cannot cancel order in ${order.status} state.` }),
          },
        ],
        isError: true,
      };
    }
    const updated = await prisma.order.update({
      where: { id: order_id },
      data: { status: "CANCELLED" },
    });
    return {
      content: [{ type: "text", text: JSON.stringify({ order_id: updated.id, status: updated.status }) }],
    };
  });

  return mcp;
}

app.post("/mcp", async (req, res) => {
  const user = await getUserFromBearer(req.headers.authorization);
  if (!user) return res.status(401).json({ error: "Missing or invalid Bearer token" });

  const server = createTwiggyMcpServer(user.id);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Twiggy API & MCP server running on :${PORT}`));