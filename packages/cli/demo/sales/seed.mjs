// GENERATED from packages/core/test/fixtures/sales by scripts/build-demo-seed.mjs — do not edit.
/**
 * Generates the SQLite demo/development database with realistic, deterministic dummy data.
 *
 *   asksafe seed                      # ~2 years of data ending today (or AGENT_TODAY)
 *   asksafe seed --today 2026-10-22   # fixed end date
 *
 * Demo users: ALICE (region 1), CAROL (regions 2 and 3), BOB and EVAL (all regions), plus anyone in
 * opts.grantAllTo (all regions).
 *
 * Built-in patterns, so interesting questions have interesting answers:
 *  - Steady growth (~1.2%/month) with Q4 seasonality (Nov/Dec peak).
 *  - Five "declining" products whose sales fall over the last ~4 months.
 *  - Carrier "SwiftLine Logistics" delivers late far more often than others.
 *  - Elevated delivery delays in the West region in the most recent full month.
 *  - Some customers inactive / churned; some invoices overdue.
 */
import { mkdirSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_SQL } from "./schema.mjs";
// ---------------------------------------------------------------------------
// Deterministic helpers
// ---------------------------------------------------------------------------
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
let rand = mulberry32(20261022);
const between = (min, max) => min + rand() * (max - min);
const int = (min, max) => Math.floor(between(min, max + 1));
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const chance = (p) => rand() < p;
const round2 = (n) => Math.round(n * 100) / 100;
function weightedPick(items, weights) {
    const total = weights.reduce((a, b) => a + b, 0);
    let r = rand() * total;
    for (let i = 0; i < items.length; i++) {
        r -= weights[i] ?? 0;
        if (r <= 0)
            return items[i];
    }
    return items[items.length - 1];
}
const DAY = 86_400_000;
const toDate = (iso) => new Date(`${iso}T00:00:00Z`);
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * DAY);
// ---------------------------------------------------------------------------
// Reference data
// ---------------------------------------------------------------------------
const REGIONS = [
    { name: "North", country: "USA", cities: ["Chicago", "Minneapolis", "Detroit", "Milwaukee"] },
    { name: "South", country: "USA", cities: ["Dallas", "Houston", "Atlanta", "Miami"] },
    { name: "East", country: "USA", cities: ["New York", "Boston", "Philadelphia", "Charlotte"] },
    { name: "West", country: "USA", cities: ["San Francisco", "Seattle", "Los Angeles", "Denver"] },
    { name: "Central", country: "USA", cities: ["Kansas City", "St. Louis", "Omaha", "Indianapolis"] },
];
const FIRST = [
    "Aarav",
    "Maya",
    "Liam",
    "Sofia",
    "Noah",
    "Priya",
    "Ethan",
    "Olivia",
    "Rohan",
    "Emma",
    "Lucas",
    "Ava",
    "Arjun",
    "Mia",
    "Daniel",
    "Zara",
];
const LAST = [
    "Sharma",
    "Johnson",
    "Patel",
    "Garcia",
    "Nguyen",
    "Smith",
    "Kumar",
    "Brown",
    "Lee",
    "Martinez",
    "Wilson",
    "Gupta",
    "Davis",
    "Clark",
];
const INDUSTRIES = [
    "Manufacturing",
    "Retail",
    "Healthcare",
    "Technology",
    "Finance",
    "Logistics",
    "Education",
    "Energy",
];
const NAME_A = [
    "Apex",
    "Blue",
    "Cedar",
    "Delta",
    "Evergreen",
    "Falcon",
    "Granite",
    "Harbor",
    "Iron",
    "Juniper",
    "Keystone",
    "Lumen",
    "Summit",
    "Northwind",
    "Orion",
    "Pioneer",
    "Quantum",
    "Redwood",
    "Silver",
    "Titan",
    "Unity",
    "Vertex",
    "Willow",
    "Zenith",
];
const NAME_B = [
    "Industries",
    "Holdings",
    "Systems",
    "Partners",
    "Group",
    "Labs",
    "Solutions",
    "Supply",
    "Health",
    "Logistics",
    "Retail",
    "Energy",
    "Works",
    "Networks",
];
const CATEGORIES = [
    {
        name: "Laptops",
        products: ["UltraBook 13", "UltraBook 15", "WorkStation Pro", "Chromebook Edu", "Rugged Field Laptop"],
        price: [650, 2400],
    },
    {
        name: "Monitors",
        products: [
            "24in FHD Monitor",
            "27in QHD Monitor",
            "32in 4K Monitor",
            "Curved 34in Monitor",
            "Portable 15in Monitor",
        ],
        price: [140, 900],
    },
    {
        name: "Networking",
        products: [
            "Edge Router X",
            "Mesh Wi-Fi Kit",
            "24-Port Switch",
            "Firewall Appliance",
            "Wi-Fi 7 Access Point",
        ],
        price: [90, 1800],
    },
    {
        name: "Accessories",
        products: [
            "Wireless Mouse",
            "Mechanical Keyboard",
            "USB-C Dock",
            "Noise-Cancel Headset",
            "Webcam 4K",
            "Laptop Backpack",
        ],
        price: [25, 320],
    },
    {
        name: "Storage",
        products: ["1TB NVMe SSD", "4TB NAS Drive", "Portable SSD 2TB", "8-Bay NAS", "Backup Tape Unit"],
        price: [80, 2600],
    },
    {
        name: "Software",
        products: [
            "Office Suite License",
            "Endpoint Security",
            "Backup Cloud 1TB",
            "Design Suite",
            "Project Planner",
        ],
        price: [60, 900],
    },
    {
        name: "Printers",
        products: ["Laser Printer Mono", "Color Laser MFP", "Label Printer", "Wide-Format Plotter"],
        price: [180, 4200],
    },
    {
        name: "Services",
        products: ["On-site Setup", "Extended Warranty 3Y", "Managed Support (Monthly)", "Data Migration"],
        price: [120, 1500],
    },
];
const CARRIERS = ["UPS", "FedEx", "DHL", "SwiftLine Logistics", "Regional Freight Co"];
const CARRIER_WEIGHTS = [30, 28, 14, 16, 12];
/** Create (or recreate) the demo SQLite database at `outPath` with data ending on `today` (YYYY-MM-DD). */
export function seedDatabase(outPath, today, opts = {}) {
    rand = mulberry32(20261022); // deterministic for a given date
    const end = toDate(today);
    const start = new Date(Date.UTC(end.getUTCFullYear() - 2, end.getUTCMonth(), 1));
    const lastFullMonthStart = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 1, 1));
    const declineStart = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 4, 1));
    mkdirSync(path.dirname(outPath), { recursive: true });
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        if (existsSync(outPath + suffix))
            rmSync(outPath + suffix);
    }
    const db = new DatabaseSync(outPath);
    db.exec(SCHEMA_SQL);
    db.exec("BEGIN");
    db.exec("PRAGMA defer_foreign_keys = ON");
    // Regions
    const insRegion = db.prepare("INSERT INTO REGIONS VALUES (?,?,?)");
    REGIONS.forEach((r, i) => insRegion.run(i + 1, r.name, r.country));
    // Sales reps (3 per region)
    const insRep = db.prepare("INSERT INTO SALES_REPS VALUES (?,?,?,?,?)");
    const repsByRegion = new Map();
    let repId = 0;
    for (let r = 1; r <= REGIONS.length; r++) {
        for (let k = 0; k < 3; k++) {
            repId++;
            const name = `${pick(FIRST)} ${pick(LAST)}`;
            insRep.run(repId, name, r, iso(addDays(start, -int(200, 2500))), `${name.toLowerCase().replace(/\W+/g, ".")}@example.com`);
            repsByRegion.set(r, [...(repsByRegion.get(r) ?? []), repId]);
        }
    }
    // Categories & products
    const insCat = db.prepare("INSERT INTO PRODUCT_CATEGORIES VALUES (?,?)");
    const insProd = db.prepare("INSERT INTO PRODUCTS VALUES (?,?,?,?,?,?,?,?)");
    const products = [];
    let productId = 0;
    CATEGORIES.forEach((c, ci) => {
        insCat.run(ci + 1, c.name);
        for (const pname of c.products) {
            productId++;
            const price = round2(between(c.price[0], c.price[1]));
            const launch = chance(0.15) ? addDays(start, int(60, 500)) : addDays(start, -int(30, 900));
            const active = chance(0.93) ? 1 : 0;
            insProd.run(productId, pname, `SKU-${String(ci + 1).padStart(2, "0")}${String(productId).padStart(3, "0")}`, ci + 1, price, round2(price * between(0.45, 0.75)), iso(launch), active);
            products.push({
                id: productId,
                price,
                popularity: between(0.4, 1.6) * (price > 1000 ? 0.6 : 1),
                declining: false,
                launch,
            });
        }
    });
    // Mark five products as declining (deterministic choice across categories)
    for (const id of [2, 9, 16, 24, 33]) {
        const p = products.find((x) => x.id === id);
        if (p)
            p.declining = true;
    }
    // Customers
    const insCust = db.prepare("INSERT INTO CUSTOMERS VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
    const customers = [];
    const usedNames = new Set();
    for (let id = 1; id <= 240; id++) {
        let name = "";
        do
            name = `${pick(NAME_A)} ${pick(NAME_B)}`;
        while (usedNames.has(name) && usedNames.size < NAME_A.length * NAME_B.length);
        if (usedNames.has(name))
            name = `${name} ${id}`;
        usedNames.add(name);
        const region = weightedPick([1, 2, 3, 4, 5], [22, 20, 24, 22, 12]);
        const segment = weightedPick(["Enterprise", "Mid-Market", "SMB"], [15, 35, 50]);
        const reps = repsByRegion.get(region) ?? [1];
        const rep = pick(reps);
        const created = chance(0.7) ? addDays(start, -int(30, 1500)) : addDays(start, int(0, 600));
        const churnAt = chance(0.1) ? addDays(start, int(250, 650)) : undefined;
        const cityList = REGIONS[region - 1]?.cities ?? ["Chicago"];
        const credit = segment === "Enterprise"
            ? int(200, 1000) * 1000
            : segment === "Mid-Market"
                ? int(50, 200) * 1000
                : int(5, 50) * 1000;
        insCust.run(id, name, segment, pick(INDUSTRIES), region, pick(cityList), rep, iso(created), credit, churnAt ? 0 : 1, `ap@${name.toLowerCase().replace(/[^a-z]+/g, "")}.example.com`, `+1-555-${String(int(100, 999))}-${String(int(1000, 9999))}`);
        customers.push({
            id,
            region,
            rep,
            segment,
            created,
            churnAt,
            weight: segment === "Enterprise" ? 4 : segment === "Mid-Market" ? 2 : 1,
        });
    }
    // Orders
    const insOrder = db.prepare("INSERT INTO SALES_ORDERS VALUES (?,?,?,?,?,?,?,?)");
    const insLine = db.prepare("INSERT INTO ORDER_LINES VALUES (?,?,?,?,?,?,?)");
    const insShip = db.prepare("INSERT INTO SHIPMENTS VALUES (?,?,?,?,?,?)");
    const insInv = db.prepare("INSERT INTO INVOICES VALUES (?,?,?,?,?,?,?)");
    const insPay = db.prepare("INSERT INTO PAYMENTS VALUES (?,?,?,?,?)");
    let orderId = 0, lineId = 0, shipId = 0, invId = 0, payId = 0;
    const totalDays = Math.round((end.getTime() - start.getTime()) / DAY);
    const seasonality = [0.9, 0.88, 1.0, 0.98, 1.0, 0.96, 0.92, 0.95, 1.02, 1.05, 1.22, 1.3];
    for (let dayIdx = 0; dayIdx <= totalDays; dayIdx++) {
        const date = addDays(start, dayIdx);
        const dow = date.getUTCDay();
        const monthsElapsed = dayIdx / 30.4;
        const growth = Math.pow(1.012, monthsElapsed);
        const weekday = dow === 0 || dow === 6 ? 0.35 : 1;
        const expected = 17 * growth * (seasonality[date.getUTCMonth()] ?? 1) * weekday;
        const n = Math.max(0, Math.round(expected + between(-4, 4)));
        const eligible = customers.filter((c) => c.created <= date && (!c.churnAt || c.churnAt > date));
        if (eligible.length === 0)
            continue;
        const weights = eligible.map((c) => c.weight);
        for (let k = 0; k < n; k++) {
            const c = weightedPick(eligible, weights);
            orderId++;
            const daysOld = Math.round((end.getTime() - date.getTime()) / DAY);
            const promised = addDays(date, int(3, 10));
            const channel = weightedPick(["Online", "Direct", "Partner"], [45, 35, 20]);
            // Lines
            const lineCount = c.segment === "Enterprise" ? int(2, 7) : int(1, 4);
            let orderTotal = 0;
            const chosen = new Set();
            for (let ln = 1; ln <= lineCount; ln++) {
                let p;
                let guard = 0;
                do {
                    p = weightedPick(products, products.map((x) => {
                        if (x.launch > date)
                            return 0;
                        let w = x.popularity;
                        if (x.declining && date >= declineStart) {
                            const monthsIn = (date.getTime() - declineStart.getTime()) / (30.4 * DAY);
                            w *= Math.max(0.15, 1 - 0.22 * (monthsIn + 1));
                        }
                        return w;
                    }));
                    guard++;
                } while (chosen.has(p.id) && guard < 10);
                chosen.add(p.id);
                lineId++;
                const qty = c.segment === "Enterprise" ? int(5, 60) : c.segment === "Mid-Market" ? int(2, 20) : int(1, 6);
                const discount = c.segment === "Enterprise"
                    ? pick([0.05, 0.1, 0.12, 0.15])
                    : chance(0.3)
                        ? pick([0.03, 0.05, 0.1])
                        : 0;
                const unitPrice = round2(p.price * between(0.97, 1.03));
                insLine.run(lineId, orderId, ln, p.id, qty, unitPrice, discount);
                orderTotal += qty * unitPrice * (1 - discount);
            }
            // Status & shipment
            let status;
            if (chance(0.035))
                status = "CANCELLED";
            else if (daysOld <= 2)
                status = "OPEN";
            else if (daysOld <= 9)
                status = chance(0.5) ? "SHIPPED" : chance(0.5) ? "DELIVERED" : "OPEN";
            else
                status = "DELIVERED";
            if (status === "SHIPPED" || status === "DELIVERED") {
                const carrier = weightedPick(CARRIERS, CARRIER_WEIGHTS);
                const shipDate = addDays(date, int(0, 3));
                let lateProb = carrier === "SwiftLine Logistics" ? 0.32 : carrier === "Regional Freight Co" ? 0.14 : 0.07;
                if (c.region === 4 && date >= lastFullMonthStart)
                    lateProb += 0.25; // West spike recently
                if (date.getUTCMonth() === 11)
                    lateProb += 0.06; // December crunch
                const isLate = chance(lateProb);
                const delivered = isLate
                    ? addDays(promised, int(1, 9))
                    : addDays(shipDate, int(1, Math.max(1, Math.round((promised.getTime() - shipDate.getTime()) / DAY))));
                const deliveredFinal = delivered > end || status === "SHIPPED" ? null : iso(delivered);
                if (deliveredFinal === null && status === "DELIVERED")
                    status = "SHIPPED";
                shipId++;
                insShip.run(shipId, orderId, carrier, iso(shipDate), deliveredFinal, deliveredFinal ? "DELIVERED" : "IN_TRANSIT");
            }
            insOrder.run(orderId, `SO-${String(orderId).padStart(6, "0")}`, c.id, c.rep, iso(date), iso(promised), status, channel);
            // Invoice & payment
            if (status !== "CANCELLED" && status !== "OPEN") {
                invId++;
                const invDate = addDays(date, int(1, 4));
                const terms = c.segment === "SMB" ? 15 : 30;
                const due = addDays(invDate, terms);
                const amount = round2(orderTotal);
                const paidLate = chance(0.18);
                const payDate = addDays(due, paidLate ? int(1, 45) : -int(0, terms - 1));
                let invStatus;
                if (payDate <= end && !chance(0.02))
                    invStatus = "PAID";
                else
                    invStatus = due < end ? "OVERDUE" : "OPEN";
                insInv.run(invId, orderId, `INV-${String(invId).padStart(6, "0")}`, iso(invDate), iso(due), amount, invStatus);
                if (invStatus === "PAID") {
                    payId++;
                    insPay.run(payId, invId, iso(payDate), amount, weightedPick(["Wire", "ACH", "Card", "Check"], [30, 40, 20, 10]));
                }
            }
        }
    }
    const access = db.prepare("INSERT INTO USER_REGION_ACCESS (USER_ID, REGION_KEY) VALUES (?, ?)");
    for (const [u, k] of [
        ["ALICE", "1"],
        ["BOB", "*"],
        ["EVAL", "*"],
        ["CAROL", "2"],
        ["CAROL", "3"],
    ])
        access.run(u, k);
    // Demo users (e.g. the person who created the demo database) see all regions.
    for (const u of new Set((opts.grantAllTo ?? []).map((x) => x.trim().toUpperCase()).filter(Boolean)))
        if (!["ALICE", "BOB", "EVAL", "CAROL"].includes(u))
            access.run(u, "*");
    db.exec("COMMIT");
    db.exec("ANALYZE");
    const count = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    const counts = {};
    for (const t of [
        "REGIONS",
        "SALES_REPS",
        "CUSTOMERS",
        "PRODUCT_CATEGORIES",
        "PRODUCTS",
        "SALES_ORDERS",
        "ORDER_LINES",
        "SHIPMENTS",
        "INVOICES",
        "PAYMENTS",
    ]) {
        counts[t] = count(t);
    }
    db.close();
    return { path: outPath, start: iso(start), end: today, counts };
}
