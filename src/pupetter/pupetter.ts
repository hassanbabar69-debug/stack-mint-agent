import axios from "axios";
import puppeteer from "puppeteer";
import { Launcher } from "chrome-launcher";
import form, { type FillFn, type FormResult } from "./Form.js";

export interface LoginInfo {
  email: string;
  password: string;
}

interface EndpointResult {
  endpoint: string;
  statusCode: number | null;
  ok: boolean;
  responseTimeMs: number;
  error?: string;
}

interface ScanResults {
  results: EndpointResult[];
  allFormResults: FormResult[];
  protectedPages: string[];
  authenticated: boolean;
  loginFailed: boolean;
}

const MAX_PAGES = 20;

const COMMON_PATHS = [
  "/blog", "/login", "/signin", "/signup", "/register",
  "/contact", "/about", "/dashboard", "/profile", "/new", "/create", "/add",
];

const LOGIN_PATHS = ["/login", "/signin", "/sign-in", "/auth/login", "/users/login"];
const LOGIN_PATTERN = /(^|\/)(log-?in|sign-?in)(\/|$)/i;
const AVOID_PATTERN = /(log-?out|sign-?out|delete|remove|destroy)/i;

function crawlableLinks(links: string[], baseHost: string): string[] {
  return links.filter((link) => {
    if (!link || link.endsWith("#")) return false;
    try {
      const u = new URL(link);
      return u.host === baseHost && !AVOID_PATTERN.test(u.pathname);
    } catch {
      return false;
    }
  });
}

async function probeRoutes(origin: string, cookie: string) {
  const found: string[] = [];
  const protectedPaths: string[] = [];

  await Promise.all(
    COMMON_PATHS.map(async (p) => {
      try {
        const target = new URL(p, origin).toString();
        const res = await axios.get(target, {
          timeout: 4000,
          maxRedirects: 0,
          validateStatus: (s) => s === 200 || (s >= 300 && s < 400),
          headers: cookie ? { Cookie: cookie } : undefined,
        });
        if (res.status === 200) {
          if (String(res.headers["content-type"] || "").includes("text/html")) found.push(target);
        } else if (LOGIN_PATTERN.test(String(res.headers["location"] || ""))) {
          protectedPaths.push(p);
        }
      } catch {}
    })
  );

  return { found, protectedPaths };
}

async function loginToApp(page: any, origin: string, login: LoginInfo): Promise<string | null> {
  for (const p of LOGIN_PATHS) {
    try {
      const res = await page.goto(new URL(p, origin).toString(), { waitUntil: "networkidle2", timeout: 10000 });
      if (!res || res.status() >= 400) continue;

      const ready: boolean = await page.evaluate(() => {
        const pw: any = document.querySelector('input[type="password"]');
        if (!pw || !pw.form) return false;
        const inputs: any[] = Array.from(pw.form.querySelectorAll("input"));
        const user =
          inputs.find((i) => i.type === "email") ||
          inputs.find(
            (i) => !["password", "hidden", "submit"].includes(i.type) && /mail|user|login/i.test(`${i.name} ${i.id} ${i.placeholder}`)
          ) ||
          inputs.find((i) => i.type === "text");
        if (!user) return false;
        user.setAttribute("data-sm-user", "1");
        pw.setAttribute("data-sm-pass", "1");
        return true;
      });
      if (!ready) continue;

      await page.type("[data-sm-user]", login.email, { delay: 5 });
      await page.type("[data-sm-pass]", login.password, { delay: 5 });

      await Promise.all([
        page.waitForNavigation({ waitUntil: "networkidle2", timeout: 10000 }).catch(() => null),
        page
          .evaluate(() => {
            const pw: any = document.querySelector("[data-sm-pass]");
            pw.form.requestSubmit();
          })
          .catch(() => {}),
      ]);

      const stillOnLogin = await page.$('input[type="password"]');
      const cookies = await page.cookies();
      if (!stillOnLogin && cookies.length > 0) {
        return cookies.map((c: any) => `${c.name}=${c.value}`).join("; ");
      }
    } catch {}
  }
  return null;
}

export default async function pups(url: string, fillWith?: FillFn, login?: LoginInfo): Promise<ScanResults> {
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: Launcher.getFirstInstallation() ?? undefined,
  });
  const page = await browser.newPage();

  const origin = new URL(url).origin;
  const baseHost = new URL(url).host;
  const discovered = new Set<string>();
  const visited = new Set<string>();
  const formActions = new Set<string>();
  const protectedPages = new Set<string>();
  const allFormResults: FormResult[] = [];

  let cookie = "";
  let authenticated = false;
  let loginFailed = false;

  page.on("response", (response) => {
    const resUrl = response.url();
    const type = response.headers()["content-type"] || "";
    if (resUrl.endsWith("favicon.ico") || resUrl.endsWith("manifest.json")) return;
    if (type.includes("application/json") || type.includes("text/html")) discovered.add(resUrl);
  });

  try {
    if (login) {
      const c = await loginToApp(page, origin, login);
      if (c) {
        cookie = c;
        authenticated = true;
        console.log("Logged in to the app with the test account");
      } else {
        loginFailed = true;
        console.log("Could not log in with the test account");
      }
    }

    const probe = await probeRoutes(origin, cookie);
    probe.protectedPaths.forEach((p) => protectedPages.add(p));
    console.log("Routes found by probing:", probe.found.length ? probe.found.join(", ") : "none");

    const queue: string[] = [url, ...probe.found.filter((p) => p !== url)];

    while (queue.length > 0 && visited.size < MAX_PAGES) {
      const current = queue.shift();
      if (!current || visited.has(current)) continue;

      try {
        console.log("Visiting:", current);
        await page.goto(current, { waitUntil: "networkidle2", timeout: 15000 });

        const landed = page.url();
        const landedPath = new URL(landed).pathname;
        visited.add(current);
        visited.add(landed);

        if (landedPath !== new URL(current).pathname && LOGIN_PATTERN.test(landedPath)) {
          protectedPages.add(new URL(current).pathname);
          console.log("Needs login:", current);
          continue;
        }

        const formResults = await form(page, landed, fillWith);
        console.log(`Forms tested on ${landed}: ${formResults.length}`);
        for (const fr of formResults) formActions.add(fr.action);
        allFormResults.push(...formResults);

        const raw: string[] = await page.$$eval("a", (anchors: any[]) => anchors.map((a) => a.href));
        for (const link of crawlableLinks(raw, baseHost)) {
          if (!visited.has(link) && !queue.includes(link)) queue.push(link);
        }
      } catch (e: any) {
        console.warn("Could not visit page:", current, "-", e.message);
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }

  const results: EndpointResult[] = [];

  for (const endpoint of discovered) {
    if (formActions.has(endpoint)) continue;
    const start = Date.now();
    try {
      const res = await axios.get(endpoint, {
        timeout: 10000,
        headers: cookie ? { Cookie: cookie } : undefined,
      });
      results.push({ endpoint, statusCode: res.status, ok: true, responseTimeMs: Date.now() - start });
    } catch (e: any) {
      results.push({
        endpoint,
        statusCode: e.response?.status ?? null,
        ok: false,
        responseTimeMs: Date.now() - start,
        error: e.message,
      });
    }
  }

  return {
    results,
    allFormResults,
    protectedPages: Array.from(protectedPages),
    authenticated,
    loginFailed,
  };
}