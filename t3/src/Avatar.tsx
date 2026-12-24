import { memo } from "react";
import sprite from "./avatars.svg?raw";

// Only the checked-in illustration sheet is used; no user text enters this markup.
export const PortraitSheet = memo(function PortraitSheet() {
  return <div className="t3b-sprite" aria-hidden="true" dangerouslySetInnerHTML={{ __html: sprite }} />;
});
export function Avatar({ avatar, size = 32 }: { avatar: string; size?: number }) {
  const id = ["lan","ze","orange","he","chen","bot"].includes(avatar) ? avatar : "bot";
  return <svg viewBox="0 0 80 80" width={size} height={size} className="t3b-avatar" aria-hidden="true">
    <use href={"#avatar-" + id}/>
  </svg>;
}
