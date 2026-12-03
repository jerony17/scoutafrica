// Which homepage featured-player slots may be shown. Pure - no imports, no
// I/O - so the rule is unit-tested directly (tests/featuredPlayerSelection
// .test.mjs). app/lib/featuredPlayers.ts fetches the slots and asks this file
// which ones to display.
//
// A slot is shown only when ALL of these hold:
//   - the admin has it switched on (active);
//   - it has a player profile (not empty, and the joined row still exists);
//   - that profile belongs to a registered account (user_id set).
// Anything else is simply not shown: there is no stand-in or demo player,
// so the homepage only ever presents genuine, account-owned profiles.

export type SlotRowLike<P extends { user_id?: string | null }> = {
  slot_key: string;
  active: boolean;
  player: P | null;
};

export function isGenuineSlot<P extends { user_id?: string | null }>(
  row: SlotRowLike<P> | null | undefined
): row is SlotRowLike<P> & { player: P } {
  return Boolean(row && row.active === true && row.player && typeof row.player.user_id === "string" && row.player.user_id.length > 0);
}

// The genuine slots among `rows`, in the order of `slotKeys` (the homepage's
// fixed card order), each with its 1-based position in that order.
export function genuineSlotsInOrder<P extends { user_id?: string | null }>(
  rows: readonly SlotRowLike<P>[] | null | undefined,
  slotKeys: readonly string[]
): { slotKey: string; displayOrder: number; player: P }[] {
  const bySlotKey = new Map((rows ?? []).map((row) => [row.slot_key, row]));
  const shown: { slotKey: string; displayOrder: number; player: P }[] = [];
  slotKeys.forEach((slotKey, index) => {
    const row = bySlotKey.get(slotKey);
    if (isGenuineSlot(row)) shown.push({ slotKey, displayOrder: index + 1, player: row.player });
  });
  return shown;
}
