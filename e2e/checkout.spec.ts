import { expect, test, type Page } from "@playwright/test";
import { generateCandidateCases, validateCandidateCases, type PageSnapshot } from "../src/generate.js";

/**
 * End-to-end coverage of the nextjs-checkout-demo (Cartline):
 * registration/login, cart, checkout, mock-PSP capture, refund, and
 * the unauthenticated redirect. Each test registers a fresh user so
 * tests never share account state in the demo's JSON store.
 */

const PASSWORD = "qa-password-123";

function uniqueEmail(tag: string): string {
  return `qa-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

async function registerViaUi(page: Page, email: string): Promise<void> {
  await page.goto("/register");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL("**/");
  await expect(page.locator("header.topbar")).toContainText(email);
}

async function addProductToCart(page: Page, productName: string): Promise<void> {
  const card = page.locator("article.card", { hasText: productName });
  await card.getByRole("button", { name: "Add to cart" }).click();
}

test("unauthenticated /orders redirects to /login", async ({ page }) => {
  await page.goto("/orders");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "Log in" })).toBeVisible();
});

test("register, add to cart, and see the cart total", async ({ page }) => {
  const email = uniqueEmail("cart");
  await registerViaUi(page, email);
  await expect(page.getByRole("heading", { name: "Products" })).toBeVisible();
  await addProductToCart(page, "Field Notebook");
  await expect(page.getByRole("heading", { name: "Cart (1)" })).toBeVisible();
  await expect(page.getByText("Total: $12.99")).toBeVisible();
});

test("checkout, simulate PSP capture, then refund from orders", async ({ page }) => {
  const email = uniqueEmail("checkout");
  await registerViaUi(page, email);
  await addProductToCart(page, "Enamel Mug");
  await page.getByRole("button", { name: "Check out" }).click();
  await expect(page.getByRole("status")).toContainText(/created \(PENDING\)/);
  await page.getByRole("button", { name: "Simulate PSP capture" }).click();
  await expect(page.getByRole("status")).toContainText("Capture applied: order is now PAID");
  await page.getByRole("link", { name: "Orders" }).click();
  await expect(page.getByRole("heading", { name: "Your orders" })).toBeVisible();
  await expect(page.locator("ul.orders")).toContainText("PAID");
  await page.getByRole("button", { name: "Refund" }).click();
  await expect(page.locator("ul.orders")).toContainText("REFUNDED");
});

test("wrong password login is rejected with an alert", async ({ page, request }) => {
  const email = uniqueEmail("login");
  const registered = await request.post("/api/auth/register", {
    data: { email, password: PASSWORD },
  });
  expect(registered.ok()).toBe(true);
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill("wrong-password-456");
  await page.getByRole("button", { name: "Log in" }).click();
  // Filter by text: Next.js also renders an empty route-announcer with role="alert".
  await expect(page.getByRole("alert").filter({ hasText: "INVALID_CREDENTIALS" })).toBeVisible();
});

test("unauthenticated checkout asks the user to log in", async ({ page }) => {
  await page.goto("/");
  await addProductToCart(page, "Sticker Pack");
  await page.getByRole("button", { name: "Check out" }).click();
  await expect(page.getByRole("status")).toContainText("Please log in before checking out.");
});

test("template generation from the live page snapshot yields validated, deterministic candidates", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Products" })).toBeVisible();
  const snapshot = await page.evaluate((): PageSnapshot => {
    const elements: PageSnapshot["elements"] = [];
    const push = (role: string, name: string, href?: string) => {
      const trimmed = name.trim().replace(/\s+/g, " ");
      if (trimmed) elements.push(href ? { role, name: trimmed, href } : { role, name: trimmed });
    };
    document.querySelectorAll("h1, h2, h3").forEach((el) => push("heading", el.textContent ?? ""));
    document.querySelectorAll("button").forEach((el) => push("button", el.textContent ?? ""));
    document.querySelectorAll("a[href]").forEach((el) => {
      push("link", el.textContent ?? "", el.getAttribute("href") ?? undefined);
    });
    document.querySelectorAll("input").forEach((el) => {
      const label = el.closest("label")?.textContent ?? el.getAttribute("placeholder") ?? el.type;
      push("textbox", label.replace(/\s+/g, " ").trim());
    });
    return { url: location.href, title: document.title, elements };
  });
  const first = generateCandidateCases(snapshot);
  const second = generateCandidateCases(snapshot);
  expect(second).toEqual(first);
  const { accepted, rejected } = validateCandidateCases(first, snapshot);
  expect(rejected).toEqual([]);
  expect(accepted.length).toBeGreaterThanOrEqual(4);
  expect(accepted.some((c) => c.target.name === "Add to cart")).toBe(true);
  expect(accepted.some((c) => c.kind === "link" && c.target.name === "Log in")).toBe(true);
});
