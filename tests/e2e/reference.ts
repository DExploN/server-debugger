import { expect, type ElectronApplication, type Page } from "@playwright/test";

export interface Viewport {
  width: number;
  height: number;
}

type Area = { selector: string; anchor?: "width" | "height" | "size" | "style"; style?: boolean };

export async function resizeWindow(
  desktop: ElectronApplication,
  page: Page,
  viewport: Viewport,
  zoom = 1,
) {
  const handle = await desktop.browserWindow(page);
  try {
    await handle.evaluate(
      (window, { width, height, zoom }) => {
        window.webContents.setZoomFactor(zoom);
        window.setContentSize(width, height);
      },
      { ...viewport, zoom },
    );
  } finally {
    await handle.dispose();
  }
  await expect
    .poll(() => page.evaluate(() => [innerWidth, innerHeight]))
    .toEqual([viewport.width / zoom, viewport.height / zoom]);
}

export function evidenceFor(page: Page, areas: Record<string, Area>) {
  return async function captureState(name: string, viewport: Viewport) {
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const geometry = await Promise.all(
      Object.entries(areas).map(async ([label, area]) => {
        const region = page.locator(area.selector).first();
        await expect(region, label).toBeVisible();
        const box = await region.boundingBox();
        if (!box) throw new Error(`Missing bounds for ${label}`);
        const style = await region.evaluate((element) => {
          const { backgroundColor, color, fontFamily, fontSize, fontWeight, borderRadius } =
            getComputedStyle(element);
          return { backgroundColor, color, fontFamily, fontSize, fontWeight, borderRadius };
        });
        return { label, ...area, box, computedStyle: style };
      }),
    );
    return {
      name,
      viewport,
      geometry,
      accessibility: await page.locator("body").ariaSnapshot(),
      focus: await page.evaluate(
        () =>
          document.activeElement?.getAttribute("aria-label") ??
          document.activeElement?.getAttribute("id") ??
          document.activeElement?.textContent?.trim().slice(0, 96) ??
          "",
      ),
      screenshot: await page.screenshot({ animations: "disabled" }),
    };
  };
}

export type ScreenEvidence = Awaited<ReturnType<ReturnType<typeof evidenceFor>>>;

export function compareGeometry(reference: ScreenEvidence, actual: ScreenEvidence): number {
  return Math.max(
    ...reference.geometry.flatMap(({ label, box, anchor, style, computedStyle }) => {
      const candidate = actual.geometry.find((region) => region.label === label);
      if (!candidate) throw new Error(`Missing shared region ${label}`);
      if (style) expect(candidate.computedStyle, label).toEqual(computedStyle);
      if (anchor === "style") return [0];
      const dimensions =
        anchor === "width"
          ? (["width"] as const)
          : anchor === "height"
            ? (["height"] as const)
            : anchor === "size"
              ? (["width", "height"] as const)
              : (["x", "y", "width", "height"] as const);
      return dimensions.map((dimension) => Math.abs(box[dimension] - candidate.box[dimension]));
    }),
  );
}
