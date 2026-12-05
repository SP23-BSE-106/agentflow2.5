"use client";

import { useEffect } from "react";

export default function FontStylesheetLoader() {
  useEffect(() => {
    const stylesheet = document.getElementById("plex-fonts");
    if (stylesheet instanceof HTMLLinkElement) {
      stylesheet.media = "all";
    }
  }, []);

  return null;
}
