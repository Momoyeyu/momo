import { useEffect, useState, type ComponentPropsWithoutRef } from "react";
import { watchArtwork } from "./artwork";
import { portraitPath, portraitUrl, type PortraitId, type PortraitSlot } from "./cast";

type Props = Omit<ComponentPropsWithoutRef<"img">, "src" | "srcSet"> & {
  portrait: PortraitId;
  plate: PortraitSlot;
};

export default function PortraitImage({ portrait, plate, ...props }: Props) {
  const [art, setArt] = useState<{ path: string; src: string } | null>(null);
  const path = portraitPath(portrait, plate);
  useEffect(() => {
    setArt(null);
    return watchArtwork(portrait, plate, image => setArt(image ? { path, src: image.src } : null));
  }, [portrait, plate, path]);
  return <img {...props} src={art?.path === path ? art.src : portraitUrl(portrait, plate)} />;
}
