import { useEffect, useState } from "react";

/**
 * "On this page" links for the Terms and Privacy pages, built from the article's section headings
 * (each gets an id so it can be linked to directly).
 */
export function LegalToc({ articleId }: { articleId: string }) {
  const [items, setItems] = useState<{ id: string; text: string }[]>([]);
  useEffect(() => {
    // Read the headings once they are in the DOM (the article renders in the same commit).
    const frame = requestAnimationFrame(() => {
      const article = document.getElementById(articleId);
      if (!article) return;
      const found = Array.from(
        article.querySelectorAll<HTMLHeadingElement>(".privacy-section > h2"),
      ).map((h) => {
        const text = (h.textContent ?? "").trim();
        if (!h.id) {
          h.id = text
            .toLowerCase()
            .replace(/^\d+\.\s*/, "")
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/(^-|-$)/g, "");
        }
        return { id: h.id, text };
      });
      setItems(found);
    });
    return () => cancelAnimationFrame(frame);
  }, [articleId]);
  if (items.length === 0) return null;
  return (
    <nav className="legal-toc" aria-label="On this page">
      <div className="legal-toc-title">On this page</div>
      <ol>
        {items.map((it) => (
          <li key={it.id}>
            <a href={`#${it.id}`}>{it.text.replace(/^\d+\.\s*/, "")}</a>
          </li>
        ))}
      </ol>
    </nav>
  );
}
