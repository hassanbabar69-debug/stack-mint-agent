import fs from "fs";
import os from "os";
import path from "path";

export interface FormResult {
  page: string;
  action: string;
  method: string;
  statusCode: number | null;
  ok: boolean;
  filledBy: "ai" | "rules";
  redirectedTo?: string;
  error?: string;
}

export interface Field {
  key: string;
  type: string;
  name: string;
  placeholder: string;
  label: string;
  required: boolean;
  minLength: number;
  maxLength: number;
  pattern: string;
}

export type FillFn = (fields: Field[]) => Promise<{ key: string; value: string }[]>;

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function testImage(): string {
  const file = path.join(os.tmpdir(), "stackmint-test.png");
  if (!fs.existsSync(file)) fs.writeFileSync(file, Buffer.from(PNG, "base64"));
  return file;
}

function ruleValue(f: Field): string {
  const hint = `${f.type} ${f.name} ${f.placeholder} ${f.label}`.toLowerCase();
  if (hint.includes("email")) return `qa${Date.now()}@example.com`;
  if (f.type === "password" || hint.includes("password")) return "Test@12345";
  if (f.type === "tel" || hint.includes("phone")) return "9876543210";
  if (f.type === "number") return "1";
  if (f.type === "url") return "https://example.com";
  if (hint.includes("name")) return "Test User";
  return "Test content";
}

const isTextLike = (f: Field) =>
  !["file", "checkbox", "radio"].includes(f.type) && !f.type.startsWith("select");

export default async function form(page: any, pageUrl: string, fillWith?: FillFn): Promise<FormResult[]> {
  const results: FormResult[] = [];
  const count: number = await page.$$eval("form", (f: any[]) => f.length);

  for (let i = 0; i < count; i++) {
    let action = pageUrl;
    let method = "POST";

    try {
      const forms = await page.$$("form");
      const current = forms[i];
      if (!current) continue;

      const meta = await current.evaluate((f: any) => ({
        action: f.action || location.href,
        method: (f.method || "get").toUpperCase(),
      }));
      action = meta.action;
      method = meta.method;
            const destructive = (() => {
        try {
          return /(log-?out|sign-?out|delete|remove|destroy)/i.test(new URL(meta.action).pathname);
        } catch {
          return false;
        }
      })();
      if (destructive) {
        results.push({
          page: pageUrl,
          action,
          method,
          statusCode: null,
          ok: true,
          filledBy: "rules",
          error: "Skipped: logout or delete action",
        });
        continue;
      }

      const fields: Field[] = await current.evaluate((f: any) =>
        Array.from(f.querySelectorAll("input, textarea, select"))
          .filter((el: any) => !["submit", "button", "hidden", "image", "reset"].includes(el.type))
          .map((el: any, idx: number) => {
            el.setAttribute("data-sm", String(idx));
            const label =
              (el.labels && el.labels[0] && el.labels[0].innerText) || el.getAttribute("aria-label") || "";
            return {
              key: String(idx),
              type: el.type || "text",
              name: el.name || el.id || "",
              placeholder: el.placeholder || "",
              label,
              required: !!el.required,
              minLength: el.minLength > 0 ? el.minLength : 0,
              maxLength: el.maxLength > 0 ? el.maxLength : 0,
              pattern: el.pattern || "",
            };
          })
      );

      const aiValues: Record<string, string> = {};
      let filledBy: "ai" | "rules" = "rules";
      const textFields = fields.filter(isTextLike);

      if (fillWith && textFields.length > 0) {
        const out = await fillWith(textFields).catch(() => []);
        for (const v of out) {
          if (v && typeof v.key === "string" && typeof v.value === "string") aiValues[v.key] = v.value;
        }
        if (Object.keys(aiValues).length > 0) filledBy = "ai";
      }

      for (const f of fields) {
        const el = await current.$(`[data-sm="${f.key}"]`);
        if (!el) continue;

        if (f.type === "file") {
          await el.uploadFile(testImage()).catch(() => {});
        } else if (f.type === "checkbox") {
          if (f.required) await el.evaluate((e: any) => { if (!e.checked) e.click(); });
        } else if (f.type === "radio") {
          await el.evaluate((e: any) => {
            const group = Array.from(e.form.querySelectorAll('input[type="radio"]')).filter(
              (r: any) => r.name === e.name
            );
            if (!group.some((r: any) => r.checked)) e.click();
          });
        } else if (f.type.startsWith("select")) {
          await el.evaluate((s: any) => {
            const option: any = Array.from(s.options).find((o: any) => o.value);
            if (option) {
              s.value = option.value;
              s.dispatchEvent(new Event("change", { bubbles: true }));
            }
          });
        } else {
          let value = aiValues[f.key] ?? ruleValue(f);
          if (f.maxLength) value = value.slice(0, f.maxLength);
          await el.click({ clickCount: 3 }).catch(() => {});
          await el.type(value, { delay: 5 }).catch(() => {});
        }
      }

      const blocked: string[] = await current.evaluate((f: any) =>
        f.checkValidity()
          ? []
          : Array.from(f.elements)
              .filter((e: any) => e.willValidate && !e.checkValidity())
              .map((e: any) => `${e.name || e.id || e.type} (${e.validationMessage})`)
      );

      if (blocked.length > 0) {
        results.push({
          page: pageUrl,
          action,
          method,
          statusCode: null,
          ok: false,
          filledBy,
          error: `Blocked by browser validation: ${blocked.join("; ")}`,
        });
      } else {
        const [response] = await Promise.all([
          page
            .waitForResponse(
              (res: any) => {
                const req = res.request();
                if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method())) return true;
                return (
                  method === "GET" &&
                  req.method() === "GET" &&
                  ["document", "fetch", "xhr"].includes(req.resourceType()) &&
                  res.url() !== pageUrl
                );
              },
              { timeout: 10000 }
            )
            .catch(() => null),
          current.evaluate((f: any) => f.requestSubmit()),
        ]);

        if (response) {
          const statusCode = response.status();
          results.push({
            page: pageUrl,
            action: response.url(),
            method: response.request().method(),
            statusCode,
            ok: statusCode >= 200 && statusCode < 400,
            filledBy,
            redirectedTo: statusCode >= 300 && statusCode < 400 ? response.headers()["location"] : undefined,
          });
        } else {
          results.push({
            page: pageUrl,
            action,
            method,
            statusCode: null,
            ok: false,
            filledBy,
            error: "No request was sent within 10 seconds after submitting",
          });
        }
      }

      await page.goto(pageUrl, { waitUntil: "networkidle2", timeout: 15000 }).catch(() => {});
    } catch (e: any) {
      results.push({
        page: pageUrl,
        action,
        method,
        statusCode: null,
        ok: false,
        filledBy: "rules",
        error: e.message,
      });
    }
  }

  return results;
}