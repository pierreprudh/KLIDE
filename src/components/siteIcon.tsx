import { useMemo, useSyncExternalStore } from "react";
import { linkIdentity } from "../linkIdentity";
import {
  cachedSiteIcon,
  ensureSiteIcon,
  siteHostOf,
  siteIconVersion,
  subscribeSiteIcons,
} from "../siteIcons";
import { LinkMark } from "./linkMark";

/**
 * The mark before a link's name: the site's own icon once Klide has fetched it,
 * the vector mark of a site Klide already knows, and the neutral globe while
 * neither is at hand.
 *
 * A site Klide draws itself wins over the same site's `.ico`: a real drawing at
 * any size beats a 16-pixel bitmap scaled into the prose, and it asks nothing of
 * the network. Everything else — the blog, the repo host, the one-off product
 * page — wears its own icon, which is the difference between a message of
 * addresses that can be scanned and one that has to be read.
 */
export function SiteIcon({ href, size = 13 }: { href: string; size?: number }) {
  const host = useMemo(() => siteHostOf(href), [href]);
  // Re-render when an icon lands. The third argument is what server rendering
  // (the specs) sees, and both sides read the same module value.
  useSyncExternalStore(subscribeSiteIcons, siteIconVersion, siteIconVersion);

  const drawn = linkIdentity(href).site;
  if (drawn) return <LinkMark site={drawn} size={size} />;

  const uri = host ? cachedSiteIcon(host) : null;
  if (uri) {
    return (
      <img
        src={uri}
        width={size}
        height={size}
        alt=""
        aria-hidden="true"
        draggable={false}
        style={{
          width: size,
          height: size,
          borderRadius: 3,
          objectFit: "contain",
          flexShrink: 0,
        }}
      />
    );
  }

  // Asked from render because a mark has no mount of its own to speak of — the
  // call is deduped per host, and the answer re-renders every link on the site
  // at once.
  if (host) ensureSiteIcon(host);
  return <LinkMark site={null} size={size} />;
}
