// Distribution-owned, reviewed operator protocols. Keep the import list fixed:
// no discovery from an apps directory and no imports of package entrypoints.
import { probe as discord } from '../../packages/discord/account-setup.ts';
import { probe as telegram } from '../../packages/telegram/account-setup.ts';
import { scan } from '../../packages/qq-bot/account-setup.ts';

export const probes = [discord, telegram];
export const scans = [scan];
