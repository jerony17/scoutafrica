import { supabase } from "./supabase";
import { PLAYER_PUBLIC_COLUMNS } from "./playerColumns";
import type { Player } from "./types";
import { genuineSlotsInOrder, isGenuineSlot } from "./featuredPlayerSelection";

// Data layer for the homepage's Hero Spotlight player and the 4 Featured
// Player Profile slots - backed by public.featured_player_slots
// (045_featured_player_slots.sql), a fixed 5-row table an admin manages
// at /admin/featured-players. Every component that consumes
// getHeroSpotlightPlayer()/getFeaturedPlayers() is written against the
// types below and never hard-codes a player itself.
//
// GENUINE PLAYERS ONLY: a slot is shown only when it is switched on, has a
// player profile, and that profile belongs to a registered account
// (lib/featuredPlayerSelection.ts). Otherwise the slot is simply not shown -
// there are no demo or stand-in players. With no genuine spotlight player
// the hero shows no spotlight card; with no genuine featured players the
// homepage hides the Featured Players section.

export interface HeroSpotlightPlayer {
  id: string;
  name: string;
  photoUrl: string | null;
  country: string;
  countryFlag: string;
  position: string;
  age: number | null;
  heightCm: number | null;
  verified: boolean;
  highlightVideoUrl: string | null;
  appearances: number | null;
  goals: number | null;
  assists: number | null;
  // The player's public profile; null only if the profile has no slug, in
  // which case the card links to /find-players instead.
  slug: string | null;
}

export interface FeaturedPlayerSlot {
  id: string;
  displayOrder: number;
  active: boolean;
  startDate: string | null;
  endDate: string | null;
  // Eligibility note for the future real implementation: featured slots
  // should likely be restricted to verified and/or premium players -
  // left as a plain boolean here so the admin page can enforce whichever
  // rule is decided, without this file guessing at business logic that
  // hasn't been specified.
  premiumEligible: boolean;
  player: {
    id: string;
    name: string;
    photoUrl: string | null;
    position: string;
    age: number | null;
    country: string;
    countryFlag: string;
    // The player's public profile (app/player-profile/[slug]); null only if
    // the profile has no slug, in which case the card links to /find-players.
    slug: string | null;
  };
}

// No flag/country-code column exists anywhere in the schema - confirmed
// via a live schema check - and public.player.nationality is free text
// typed by the player at signup (no dropdown, no ISO code - confirmed in
// app/register-player/page.tsx), so there is no authoritative source for
// a flag emoji. This is a best-effort, case-insensitive lookup covering
// the countries this app's own copy already references,
// easily extended. An unmatched name renders with no flag rather than a
// wrong one.
const COUNTRY_FLAGS: Record<string, string> = {
  nigeria: "🇳🇬",
  ghana: "🇬🇭",
  "cote d'ivoire": "🇨🇮",
  "côte d'ivoire": "🇨🇮",
  "ivory coast": "🇨🇮",
  senegal: "🇸🇳",
  cameroon: "🇨🇲",
  "south africa": "🇿🇦",
  egypt: "🇪🇬",
  morocco: "🇲🇦",
  algeria: "🇩🇿",
  tunisia: "🇹🇳",
  kenya: "🇰🇪",
  mali: "🇲🇱",
  "burkina faso": "🇧🇫",
  drc: "🇨🇩",
  "democratic republic of the congo": "🇨🇩",
  congo: "🇨🇬",
  zambia: "🇿🇲",
  zimbabwe: "🇿🇼",
  tanzania: "🇹🇿",
  uganda: "🇺🇬",
  guinea: "🇬🇳",
  "guinea-bissau": "🇬🇼",
  benin: "🇧🇯",
  togo: "🇹🇬",
  gabon: "🇬🇦",
  angola: "🇦🇴",
  mozambique: "🇲🇿",
  namibia: "🇳🇦",
  botswana: "🇧🇼",
  gambia: "🇬🇲",
  "sierra leone": "🇸🇱",
  liberia: "🇱🇷",
  mauritania: "🇲🇷",
  niger: "🇳🇪",
  chad: "🇹🇩",
  rwanda: "🇷🇼",
  ethiopia: "🇪🇹",
  sudan: "🇸🇩",
  libya: "🇱🇾",
  comoros: "🇰🇲",
  "cape verde": "🇨🇻",
  "equatorial guinea": "🇬🇶",
  eswatini: "🇸🇿",
  lesotho: "🇱🇸",
  malawi: "🇲🇼",
  madagascar: "🇲🇬",
};

function countryToFlag(country: string | null): string {
  if (!country) return "";
  return COUNTRY_FLAGS[country.trim().toLowerCase()] ?? "";
}

function playerToFeaturedEntry(player: Player) {
  return {
    id: String(player.id),
    name: player.full_name ?? "Unnamed Player",
    photoUrl: player.photo_url,
    position: player.position ?? "—",
    age: player.age,
    country: player.nationality ?? "—",
    countryFlag: countryToFlag(player.nationality),
    slug: player.slug,
  };
}

function playerToHeroSpotlight(id: string, player: Player): HeroSpotlightPlayer {
  return {
    id,
    name: player.full_name ?? "Unnamed Player",
    photoUrl: player.photo_url,
    country: player.nationality ?? "—",
    countryFlag: countryToFlag(player.nationality),
    position: player.position ?? "—",
    age: player.age,
    heightCm: player.height,
    verified: player.verified ?? false,
    // No highlight-video linkage exists yet: public.videos.player_id is
    // a uuid (matches auth user ids elsewhere in this schema), not
    // public.player's bigint id, so there is no clean join available -
    // and the spotlight card's video area is itself just a static
    // play-button placeholder today (no real player component wired up
    // to actually play anything), so this stays null.
    highlightVideoUrl: null,
    appearances: player.matches,
    goals: player.goals,
    assists: player.assists,
    slug: player.slug,
  };
}

const FEATURED_SLOT_KEYS = ["featured_1", "featured_2", "featured_3", "featured_4"] as const;

type SlotRow = {
  slot_key: string;
  active: boolean;
  player: Player | null;
};

// The hero's spotlight player, or null when the slot has no genuine player
// (the hero then shows no spotlight card).
export async function getHeroSpotlightPlayer(): Promise<HeroSpotlightPlayer | null> {
  const { data } = await supabase
    .from("featured_player_slots")
    .select(`slot_key, active, player:player_id(${PLAYER_PUBLIC_COLUMNS})`)
    .eq("slot_key", "hero_spotlight")
    .eq("active", true)
    .maybeSingle<SlotRow>();

  if (!isGenuineSlot(data)) return null;
  return playerToHeroSpotlight(`slot-hero_spotlight-${data.player.id}`, data.player);
}

// Only the featured slots holding a genuine player, in slot order (possibly
// none - the homepage then hides the section).
export async function getFeaturedPlayers(): Promise<FeaturedPlayerSlot[]> {
  const { data } = await supabase
    .from("featured_player_slots")
    .select(`slot_key, active, player:player_id(${PLAYER_PUBLIC_COLUMNS})`)
    .in("slot_key", FEATURED_SLOT_KEYS)
    .eq("active", true)
    .returns<SlotRow[]>();

  return genuineSlotsInOrder(data, FEATURED_SLOT_KEYS).map(({ slotKey, displayOrder, player }) => ({
    id: `slot-${slotKey}-${player.id}`,
    displayOrder,
    active: true,
    startDate: null,
    endDate: null,
    premiumEligible: false,
    player: playerToFeaturedEntry(player),
  }));
}
