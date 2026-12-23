import { useState } from "react";
import { authEnabled, signOut } from "./client";
import { useCurrentUser } from "./use-current-user";

/**
 * Signed-in identity chip + sign-out. Sign-out is hidden when auth is disabled:
 * the development user has nothing to sign out of.
 */
export function UserButton() {
  const user = useCurrentUser();
  // Sign-out can take a moment, and can fail, so the control shows it is working
  // and cannot be fired twice.
  const [signingOut, setSigningOut] = useState(false);
  if (!user) return null;
  const label = user.displayName ?? user.primaryEmail ?? "Account";
  return (
    <div className="flex items-center gap-2">
      {user.profileImageUrl ? (
        <img
          src={user.profileImageUrl}
          alt=""
          className="h-8 w-8 rounded-full object-cover"
        />
      ) : (
        <span className="grid size-7 place-items-center rounded-full bg-[#e3e3e3] text-xs font-semibold text-ink">
          {label.charAt(0).toUpperCase()}
        </span>
      )}
      <span className="hidden text-[13px] font-medium sm:inline">{label}</span>
      {authEnabled && (
        <button
          type="button"
          disabled={signingOut}
          onClick={() => {
            setSigningOut(true);
            // Success navigates away; on failure re-enable so it can be retried.
            void signOut().catch(() => setSigningOut(false));
          }}
          className="cursor-pointer text-sm underline-offset-4 opacity-70 hover:underline disabled:cursor-wait disabled:no-underline"
        >
          {signingOut ? "Signing out…" : "Sign out"}
        </button>
      )}
    </div>
  );
}
