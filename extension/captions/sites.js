/*
 * fol: per-site hints for finding caption text that the platform already shows.
 *
 * GUESS: most selectors below are best guesses. Facebook, Instagram and TikTok
 * ship obfuscated, frequently changing class names, so none of these are
 * guaranteed. When no selector matches, content.js falls back to a generic
 * heuristic: short text drawn over the lower part of the video that keeps
 * changing while the video plays. That fallback is what makes this work at all
 * on sites where the selectors below go stale.
 */
(function () {
  "use strict";

  const SITES = {
    tiktok: {
      match: /(^|\.)tiktok\.com$/,
      // GUESS: TikTok's styled-components keep readable suffixes such as
      // "DivCaptionContainer" / "DivSubtitle" in class names.
      captionSelectors: [
        '[class*="DivCaption"]',
        '[class*="DivSubtitle"]',
        '[class*="SubtitleContainer"]',
        '[data-e2e*="subtitle"]',
      ],
      // Text near the video that is NOT a caption (description, author, music).
      ignoreSelectors: [
        '[data-e2e="browse-video-desc"]',
        '[data-e2e="video-desc"]',
        '[data-e2e*="music"]',
        '[data-e2e*="author"]',
      ],
    },
    instagram: {
      match: /(^|\.)instagram\.com$/,
      // GUESS: Instagram auto-captions on reels are plain spans over the player
      // with obfuscated classes; there is no stable hook we know of.
      captionSelectors: ['[data-testid*="caption"] span', '[aria-live] span'],
      ignoreSelectors: ["header", "h1", "h2", "time"],
    },
    youtube: {
      match: /(^|\.)youtube\.com$/,
      // YouTube's own captions: one span per line inside .caption-window. These
      // class names have been stable for years.
      captionSelectors: [".ytp-caption-segment"],
      ignoreSelectors: [".ytp-chrome-top", ".ytp-chrome-bottom", ".ytp-title", ".ytp-ce-element", ".ytp-tooltip", ".ytp-ad-module"],
    },
    facebook: {
      match: /(^|\.)facebook\.com$/,
      // GUESS: Facebook's player renders captions in a positioned div over the
      // video, sometimes inside an aria-live region.
      captionSelectors: [
        '[data-testid*="caption"]',
        '[data-visualcompletion="ignore"] [dir="auto"]',
        '[aria-live="polite"] [dir="auto"]',
      ],
      ignoreSelectors: ["h2", "h3", "h4", "time"],
    },
  };

  function detectSite(hostname) {
    for (const [name, cfg] of Object.entries(SITES)) {
      if (cfg.match.test(hostname)) return { name, ...cfg };
    }
    // Unknown host (for example the local test page): generic heuristic only.
    return { name: "generic", captionSelectors: [], ignoreSelectors: [] };
  }

  self.FOL_CAPTION_SITES = { SITES, detectSite };
})();
