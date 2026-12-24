import { useEffect, type ReactNode } from "react";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { useEdits } from "@/lib/edits-context";
import { applyRemoteHerbs } from "@/lib/herb-editor";
import { applyRemoteCopy, applyRemoteImages } from "@/lib/site-editor";

export function SiteShell({ children }: { children: ReactNode }) {
  const edits = useEdits();
  useEffect(() => {
    // Dane publiczne pochodzą już z loadera strony. Bez drugiego żądania przy starcie.
    async function syncLocalEdits() {
      applyRemoteCopy(edits.copy);
      applyRemoteHerbs(edits.herbs);
      await applyRemoteImages(edits.images);
    }
    void syncLocalEdits().catch(() => undefined);
  }, [edits]);
  return (
    <div className="flex min-h-screen flex-col bg-paper">
      <a
        href="#tresc"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:bg-forest focus:px-3 focus:py-2 focus:text-cream"
      >
        Przejdź do treści
      </a>
      <SiteHeader />
      <main id="tresc" className="flex-1">
        {children}
      </main>
      <SiteFooter />
    </div>
  );
}
