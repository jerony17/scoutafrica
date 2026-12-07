"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "../lib/supabase";
import FormField, { fieldLabelClass } from "../components/auth/FormField";

export default function RegisterPlayer() {
  const router = useRouter();

  // Gate the entire page behind this check before the form is ever rendered,
  // rather than only checking at submit time. This is what actually prevents
  // an existing player from reaching insert() again - the form itself is
  // never shown to them, not just blocked on submit.
  const [checkingAccess, setCheckingAccess] = useState(true);

  const [fullName, setFullName] = useState("");
  const [age, setAge] = useState("");
  const [nationality, setNationality] = useState("");
  const [position, setPosition] = useState("");
  const [currentClub, setCurrentClub] = useState("");
  const [photo, setPhoto] = useState<File | null>(null);

  useEffect(() => {
    async function checkExistingPlayer() {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) {
        router.replace("/signin");
        return;
      }

      // The admin account stays separate from player profiles.
      if (user.app_metadata?.is_admin === true) {
        router.replace("/admin");
        return;
      }

      const { data: existingPlayer, error: existingPlayerError } = await supabase
        .from("player")
        .select("id")
        .eq("user_id", user.id)
        .maybeSingle();

      if (existingPlayerError) {
        console.error(
          "register-player: failed to check for existing player row:",
          existingPlayerError
        );
        // Fail closed toward the dashboard rather than risk showing the form
        // to someone who may already have a profile.
        router.replace("/player-dashboard");
        return;
      }

      if (existingPlayer) {
        router.replace("/player-dashboard");
        return;
      }

      setCheckingAccess(false);
    }

    checkExistingPlayer();
  }, [router]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      alert("Please sign in first.");
      return;
    }

    if (!fullName.trim()) {
      alert("Please enter your full name.");
      return;
    }

    const ageNumber = Number(age);
    if (!age || !Number.isFinite(ageNumber) || ageNumber < 14 || ageNumber > 45) {
      alert("Please enter a valid age between 14 and 45.");
      return;
    }

    if (!nationality.trim()) {
      alert("Please enter your nationality.");
      return;
    }

    if (!position.trim()) {
      alert("Please select your position.");
      return;
    }

    // Generate ScoutAfrica ID
    const scoutAfricaId = "SA-" + Math.floor(100000 + Math.random() * 900000);

    // Generate a unique, URL-safe slug from the player's name. Appending the
    // same random digits used for scoutAfricaId guarantees uniqueness without
    // an extra query, and the "player" fallback + player_slug_unique DB
    // constraint (migration 010) both cover the case of an empty/unusual name.
    function slugify(text: string) {
      return text
        .toString()
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
    }

    const slugBase = slugify(fullName) || "player";
    const slugSuffix = scoutAfricaId.replace("SA-", "");
    const slug = `${slugBase}-${slugSuffix}`;

    let photoUrl = "";

    if (photo) {
      // Sanitize the original filename before using it as a Storage key -
      // defensive hygiene, not a fix for a currently-reproducing bug (see
      // the investigation note below). Mirrors the slugify() pattern
      // already used above, keeping the extension's dot intact.
      const safePhotoName = photo.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9.]+/g, "-")
        .replace(/-+/g, "-");
      // Owner-scoped path (<auth.uid()>/...) so the storage policy can
      // enforce that only this user may write/replace/delete this object -
      // see supabase/migrations/046_secure_legacy_storage_buckets.sql.
      const fileName = `${user.id}/${Date.now()}-${safePhotoName}`;

      const { error: uploadError } = await supabase.storage
        .from("player-photos")
        .upload(fileName, photo);

      if (uploadError) {
        alert(uploadError.message);
        return;
      }

      const { data } = supabase.storage.from("player-photos").getPublicUrl(fileName);

      photoUrl = data.publicUrl;
    }

    // player_user_id_unique (migration 015) remains as the final,
    // database-level backstop against duplicate rows regardless of any
    // client-side state (e.g. two tabs open at once) - the page-load guard
    // above is what actually stops a returning player from ever seeing this
    // form again, which is the real fix for the reported issue.
    const { error } = await supabase.from("player").insert([
      {
        full_name: fullName,
        age: Number(age),
        nationality,
        position,
        current_club: currentClub,
        photo_url: photoUrl,

        email: user.email,
        user_id: user.id,
        scoutafrica_id: scoutAfricaId,
        slug: slug,
      },
    ]);

    if (error) {
      console.error(error);
      alert(error.message);
    } else {
      alert("Player registered successfully");
      router.replace("/player-dashboard");
    }
  };

  if (checkingAccess) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-gray-50 text-gray-900">
        Checking your account...
      </main>
    );
  }

  return (
    <main className="min-h-screen flex flex-col items-center justify-center bg-gray-50 px-4 py-10 [color-scheme:light]">
      <h1 className="text-4xl font-bold text-green-700 mb-8 text-center">Player Registration</h1>

      <form
        onSubmit={handleSubmit}
        className="w-full max-w-xl bg-white p-6 sm:p-8 rounded-2xl shadow-md text-gray-900"
      >
        <FormField
          id="player-full-name"
          label="Full Name"
          type="text"
          autoComplete="name"
          placeholder="e.g. Amara Okafor"
          value={fullName}
          onChange={(e) => setFullName(e.target.value)}
        />

        <FormField
          id="player-age"
          label="Age"
          type="number"
          inputMode="numeric"
          placeholder="e.g. 19"
          value={age}
          onChange={(e) => setAge(e.target.value)}
        />

        <FormField
          id="player-nationality"
          label="Nationality"
          type="text"
          placeholder="e.g. Ghanaian"
          value={nationality}
          onChange={(e) => setNationality(e.target.value)}
        />

        <FormField
          id="player-position"
          label="Position"
          type="text"
          placeholder="e.g. Striker"
          value={position}
          onChange={(e) => setPosition(e.target.value)}
        />

        <FormField
          id="player-current-club"
          label="Current Club"
          type="text"
          placeholder="e.g. Accra Lions FC"
          value={currentClub}
          onChange={(e) => setCurrentClub(e.target.value)}
        />

        <div className="mb-4">
          <label htmlFor="player-photo" className={fieldLabelClass}>Player Photo</label>

          <input
            id="player-photo"
            type="file"
            accept="image/*"
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
              if (e.target.files && e.target.files.length > 0) {
                setPhoto(e.target.files[0]);
              }
            }}
            className="block w-full rounded-lg border border-gray-500 bg-white p-3 text-base text-gray-900 file:mr-3 file:rounded-md file:border-0 file:bg-green-100 file:px-3 file:py-2 file:font-semibold file:text-green-800"
          />
        </div>

        <button
          type="submit"
          className="w-full bg-green-600 text-white p-3 rounded mt-4"
        >
          Submit Profile
        </button>
      </form>
    </main>
  );
}
