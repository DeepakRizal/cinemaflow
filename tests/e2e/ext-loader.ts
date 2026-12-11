import type { BrowserContext } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

export const EXTENSION_DIST = path.resolve(process.cwd(), 'apps/extension/dist');

/**
 * Copies the built extension into an isolated profile subfolder so Chromium's
 * generated `_metadata` indexed rulesets never pollute `apps/extension/dist`.
 */
export function prepareIsolatedExtensionDir(userDataDir: string): string {
  const dest = path.join(userDataDir, 'unpacked-ext');
  fs.cpSync(EXTENSION_DIST, dest, { recursive: true });
  fs.rmSync(path.join(dest, '_metadata'), { recursive: true, force: true });
  return dest;
}

/**
 * Queries `chrome://extensions` internals for any manifest or runtime errors
 * recorded against the loaded extension.
 */
export async function inspectExtensionErrors(
  context: BrowserContext,
  extensionId: string
): Promise<{ found: boolean; manifestErrors: unknown[]; runtimeErrors: unknown[]; state: string | null }> {
  const page = await context.newPage();
  try {
    await page.goto('chrome://extensions');
    await page.waitForTimeout(250);
    return await page.evaluate((id) => {
      const manager = document.querySelector('extensions-manager');
      const itemList = manager?.shadowRoot?.querySelector('extensions-item-list');
      const items = Array.from(itemList?.shadowRoot?.querySelectorAll('extensions-item') ?? []) as Array<
        Element & {
          data?: {
            state?: string;
            manifestErrors?: unknown[];
            runtimeErrors?: unknown[];
          };
        }
      >;
      const match = items.find((el) => el.getAttribute('id') === id);
      return {
        found: Boolean(match),
        manifestErrors: match?.data?.manifestErrors ?? [],
        runtimeErrors: match?.data?.runtimeErrors ?? [],
        state: match?.data?.state ?? null,
      };
    }, extensionId);
  } finally {
    await page.close();
  }
}

