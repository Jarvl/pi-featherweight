/**
 * Writes six service logs (about 45K tokens in all) in which order ORD-58213 fails. The order id
 * only appears at the gateway; the other services log the request id, so the model has to find
 * it first and then follow it. Inventory fails first (INV-409), orders then fails because of it,
 * and the gateway answers 502 after 1,847 ms. A similar order, ORD-58231, fails in payments.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export default function generate(dir: string): void {
	let seed = 31;
	const rand = (n: number) => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return seed % n;
	};
	const services = ["gateway", "auth", "orders", "inventory", "payments", "notify"];
	const logs = new Map<string, { t: number; line: string }[]>(services.map((s) => [s, []]));
	const base = Date.UTC(2026, 11, 10, 14, 0, 0);
	const stamp = (t: number) => new Date(base + t).toISOString();
	const log = (svc: string, t: number, level: string, rest: string) =>
		logs.get(svc)?.push({ t, line: `${stamp(t)} ${level.padEnd(5)} ${svc} ${rest}` });
	const reqId = () => `r-${(0x10000 + rand(0xeffff)).toString(16)}`;

	// Background traffic: successful orders through every service.
	for (let i = 0; i < 230; i++) {
		const t = i * 1500 + rand(800);
		const req = reqId();
		const order = `ORD-${50000 + rand(9999)}`;
		const ms = 120 + rand(600);
		log("gateway", t, "INFO", `req=${req} received POST /orders order=${order}`);
		log("auth", t + 5, "INFO", `req=${req} token ok user=u${rand(9000)}`);
		log("orders", t + 12, "INFO", `req=${req} creating order items=${1 + rand(6)}`);
		log("inventory", t + 30, "INFO", `req=${req} reserved sku=SKU-${rand(900)} qty=${1 + rand(5)}`);
		log(
			"payments",
			t + 60,
			"INFO",
			`req=${req} charged amount=${(5 + rand(50000) / 100).toFixed(2)} card=****${1000 + rand(8999)}`,
		);
		log("notify", t + ms - 10, "INFO", `req=${req} email queued template=order_confirmed`);
		log("gateway", t + ms, "INFO", `req=${req} responded 201 in ${ms}ms`);
		if (rand(9) === 0)
			log("inventory", t + 31, "WARN", `req=${req} low stock sku=SKU-${rand(900)} left=${rand(5)}`);
	}

	// The decoy: ORD-58231 fails in payments.
	const t1 = 120 * 1500 + 400;
	log("gateway", t1, "INFO", "req=r-5a3c9 received POST /orders order=ORD-58231");
	log("auth", t1 + 6, "INFO", "req=r-5a3c9 token ok user=u4411");
	log("orders", t1 + 14, "INFO", "req=r-5a3c9 creating order items=2");
	log("inventory", t1 + 33, "INFO", "req=r-5a3c9 reserved sku=SKU-114 qty=2");
	log("payments", t1 + 70, "ERROR", "req=r-5a3c9 charge failed code=PAY-402 card declined");
	log("orders", t1 + 75, "ERROR", "req=r-5a3c9 payment failed, order cancelled");
	log("gateway", t1 + 690, "WARN", "req=r-5a3c9 responded 402 in 690ms");

	// The incident: ORD-58213 fails in inventory first.
	const t2 = 152 * 1500 + 700;
	log("gateway", t2, "INFO", "req=r-7f3a2 received POST /orders order=ORD-58213");
	log("auth", t2 + 4, "INFO", "req=r-7f3a2 token ok user=u2087");
	log("orders", t2 + 11, "INFO", "req=r-7f3a2 creating order items=3");
	log(
		"inventory",
		t2 + 1520,
		"ERROR",
		"req=r-7f3a2 reserve failed code=INV-409 stock row locked after 1500ms",
	);
	log("orders", t2 + 1530, "ERROR", "req=r-7f3a2 downstream call failed: inventory returned 409");
	log("orders", t2 + 1531, "WARN", "req=r-7f3a2 retry budget exhausted (code=ORD-503)");
	log("gateway", t2 + 1847, "ERROR", "req=r-7f3a2 responded 502 in 1847ms");

	mkdirSync(join(dir, "logs"), { recursive: true });
	for (const [svc, lines] of logs) {
		lines.sort((a, b) => a.t - b.t);
		writeFileSync(join(dir, "logs", `${svc}.log`), `${lines.map((l) => l.line).join("\n")}\n`);
	}
}
