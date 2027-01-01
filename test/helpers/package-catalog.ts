import { readFileSync } from 'node:fs';
import discordCatalog from '../../packages/discord/catalog.js';
import qqBotCatalog from '../../packages/qq-bot/catalog.js';

/** Packages that define their catalog in `catalog.ts`; the package build writes it as `catalog.json`. */
const GENERATED_CATALOGS: Readonly<Record<string, () => unknown>> = { discord: discordCatalog, 'qq-bot': qqBotCatalog };

/** The `catalog.json` text of a built `packages/<id>/`, without running the build. */
export function packageCatalogText(id: string): string {
  const generated = GENERATED_CATALOGS[id];
  return generated
    ? `${JSON.stringify(generated(), null, 2)}\n`
    : readFileSync(new URL(`../../packages/${id}/catalog.json`, import.meta.url), 'utf8');
}
