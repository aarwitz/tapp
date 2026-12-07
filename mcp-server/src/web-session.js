// What a web session does to a page — one implementation, two front doors.
//
// The MCP server (`tapp_session`) and the CLI (`tapp session`) hold a session differently: the
// MCP server keeps the browser in memory because it is long-lived, while the CLI reconnects to a
// browser it left running. What they DO to the page once they have it must not differ, so it
// lives here and both import it. Two copies of this is how `look --text` came to exist on one
// surface and not the other (2026-12-06).
import { findSignInSubmit } from "./sign-in.js";

export async function webSessionSnapshot(page) {
  const snapshot = await page.evaluate(() => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
    };
    const controls = [...document.querySelectorAll("button,a[href],input,textarea,select,[role=button],[role=tab],[role=checkbox],[role=switch],[role=status],[role=alert],h2,h3,p,li")]
      .filter((element) => element instanceof HTMLElement && visible(element))
      .slice(0, 250)
      .map((element) => {
        const rect = element.getBoundingClientRect();
        const label = String(element.getAttribute("aria-label") || element.labels?.[0]?.textContent || element.textContent || element.getAttribute("placeholder") || element.getAttribute("name") || element.id || "").replace(/\s+/g, " ").trim().slice(0, 160);
        const interactive = element.matches("button,a[href],input,textarea,select,[role=button],[role=tab],[role=checkbox],[role=switch]");
        return {
          id: element.getAttribute("data-testid") || element.id || element.getAttribute("name") || "",
          label,
          type: element.getAttribute("role") || element.tagName.toLowerCase(),
          role: element.getAttribute("role") || (element.matches("button,[role=button]") ? "button" : element.matches("a") ? "link" : element.matches("input,textarea,select") ? "input" : "text"),
          enabled: !(element.disabled || element.getAttribute("aria-disabled") === "true"),
          hittable: interactive,
          clickable: element.matches("button,a,[role=button],[role=tab],[role=checkbox],[role=switch]") && !(element.disabled || element.getAttribute("aria-disabled") === "true"),
          secure: element instanceof HTMLInputElement && element.type === "password",
          frame: { x:Math.round(rect.x), y:Math.round(rect.y), width:Math.round(rect.width), height:Math.round(rect.height) },
        };
      })
      .filter((element) => element.label);
    const heading = document.querySelector("h1,[role=heading]")?.textContent?.replace(/\s+/g, " ").trim();
    return { screenTitle:heading || document.title || location.pathname || "Web application", elements:controls, url:location.href };
  });
  return snapshot;
}

function webAttributeSelector(attribute, value) {
  return `[${attribute}="${String(value || "").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"]`;
}

export async function firstVisibleWebLocator(page, target, { input = false } = {}) {
  const value = String(target || "").trim();
  if (!value) return null;
  const candidates = [
    page.locator(webAttributeSelector("data-testid", value)).first(),
    page.locator(webAttributeSelector("id", value)).first(),
    page.locator(webAttributeSelector("name", value)).first(),
    page.getByLabel(value, { exact: true }).first(),
    ...(input ? [page.getByPlaceholder(value, { exact: true }).first()] : [
      page.getByRole("button", { name:value, exact:true }).first(),
      page.getByRole("link", { name:value, exact:true }).first(),
      page.getByText(value, { exact:true }).first(),
    ]),
  ];
  for (const locator of candidates) if (await locator.isVisible().catch(() => false)) return locator;
  const fallback = page.getByText(value, { exact:false }).first();
  return await fallback.isVisible().catch(() => false) ? fallback : null;
}

/**
 * One step of a web session, applied to a live page. Returns what happened; the caller keeps the
 * session's own bookkeeping (the latest tree, the recorded steps, when the app ends).
 *
 * `creds` are the session's remembered test credentials, used by `login` when the call carries
 * none of its own.
 */
export async function actOnWebPage(page, cmd, { creds = {} } = {}) {
  let status = "ok";
  let detail = null;
  let typedInto = null;
  const session = { page, creds };
  try {
      if (cmd.action === "tap") {
        const target = cmd.id || cmd.label || "";
        if (!target && Number.isFinite(cmd.x) && Number.isFinite(cmd.y)) await session.page.mouse.click(cmd.x, cmd.y);
        else {
          const locator = await firstVisibleWebLocator(session.page, target);
          if (!locator) { status = "not_found"; detail = "No visible web control matched the semantic target"; }
          else await locator.click({ timeout:10_000 });
        }
      } else if (cmd.action === "type") {
        const locator = await firstVisibleWebLocator(session.page, cmd.id || cmd.label || "", { input:true });
        if (!locator) { status = "not_found"; detail = "No visible web field matched the semantic target"; }
        else { await locator.fill(String(cmd.text || "")); typedInto = cmd.id || cmd.label || null; }
      } else if (cmd.action === "wait") {
        const deadline = Date.now() + Math.max(100, Math.min(60_000, Number(cmd.timeoutMs) || 5000));
        let locator = null;
        while (!locator && Date.now() < deadline) {
          locator = await firstVisibleWebLocator(session.page, cmd.id || cmd.text || "");
          if (!locator) await session.page.waitForTimeout(120);
        }
        if (!locator) { status = "timeout"; detail = `Timed out waiting for ${cmd.id || cmd.text || "target"}`; }
      } else if (cmd.action === "login") {
        const emailValue = cmd.email || session.creds.email || "";
        const passwordValue = cmd.password || session.creds.password || "";
        if (!emailValue || !passwordValue) { status = "missing_credentials"; detail = "Email and password are required"; }
        else {
          const email = await firstVisibleWebLocator(session.page, "Email", { input:true })
            || session.page.locator("input[type=email], input[name*=mail i], input[name*=user i], input[id*=mail i], input[id*=user i]").first();
          const password = session.page.locator("input[type=password]").first();
          if (!(await email.isVisible().catch(() => false)) || !(await password.isVisible().catch(() => false))) {
            status = "not_found"; detail = "Could not identify email and password fields";
          } else {
            await email.fill(emailValue);
            await password.fill(passwordValue);
            const submit = await findSignInSubmit(session.page);
            if (!submit) { status = "not_found"; detail = "Could not identify a sign-in control"; }
            else {
              await submit.locator.click();
              await session.page.waitForTimeout(500);
              if (await password.isVisible().catch(() => false)) { status = "still_on_login"; detail = "Submit left the app on the login screen"; }
            }
          }
        }
      } else if (cmd.action === "back") {
        await session.page.goBack({ waitUntil:"domcontentloaded", timeout:10_000 }).catch(() => {});
      } else if (cmd.action === "swipe") {
        const amount = ["down", "right"].includes(cmd.direction) ? -650 : 650;
        await session.page.mouse.wheel(cmd.direction === "left" || cmd.direction === "right" ? amount : 0, cmd.direction === "up" || cmd.direction === "down" ? amount : 650);
      } else if (!['tree', 'screenshot'].includes(cmd.action)) {
        status = "error"; detail = `Unsupported web session action '${cmd.action}'`;
      }
    await session.page.waitForTimeout(300);
  } catch (error) {
    status = error.name === "TimeoutError" ? "timeout" : "error";
    detail = error.message || String(error);
  }
  return { status, detail, typedInto };
}
