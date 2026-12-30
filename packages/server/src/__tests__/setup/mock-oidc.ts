import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** Hand-build an HS256-shaped (unsigned-but-well-formed) JWT for the claims. */
export function makeJwt(claims: Record<string, unknown>): string {
	const b64 = (o: unknown) =>
		Buffer.from(JSON.stringify(o)).toString("base64url");
	return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}.sig`;
}

/** A mock OIDC provider: /authorize → /token → /userinfo, all for one identity. */
export function startMockOidc(
	claims: Record<string, unknown>,
	accessToken: string,
): Promise<{ server: Server; baseUrl: string }> {
	const idToken = makeJwt(claims);

	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (req.method === "GET" && url.pathname === "/authorize") {
			const redirectUri = url.searchParams.get("redirect_uri") ?? "";
			const state = url.searchParams.get("state") ?? "";
			const back = new URL(redirectUri);
			back.searchParams.set("code", "mock-auth-code");
			back.searchParams.set("state", state);
			res.statusCode = 302;
			res.setHeader("location", back.toString());
			res.end();
			return;
		}
		if (req.method === "POST" && url.pathname === "/token") {
			res.statusCode = 200;
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					access_token: accessToken,
					token_type: "Bearer",
					id_token: idToken,
				}),
			);
			return;
		}
		if (req.method === "GET" && url.pathname === "/userinfo") {
			res.statusCode = 200;
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify(claims));
			return;
		}
		res.statusCode = 404;
		res.end();
	});

	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
		});
	});
}

/** First `name=value` pair of every Set-Cookie, joined into a Cookie header. */
export function cookieHeaderFrom(res: Response): string {
	const set =
		typeof res.headers.getSetCookie === "function"
			? res.headers.getSetCookie()
			: [];
	return set
		.map((c) => c.split(";", 1)[0])
		.filter(Boolean)
		.join("; ");
}
