interface Segment {
  node: Text;
  offset: number;
  end: number;
}

interface Matches {
  element: Element;
  text: string;
  segments: readonly Segment[];
  segmentIndex: number;
  first: number;
  count: number;
}

function* ranges(group: Matches, pattern: RegExp) {
  const { text, segments, segmentIndex, first } = group;
  const segment = segments[segmentIndex]!;
  let endIndex = segmentIndex;
  pattern.lastIndex = first;
  for (
    let match = pattern.exec(text);
    match && match.index < segment.end;
    match = pattern.exec(text)
  ) {
    const end = match.index + match[0].length;
    while (end > segments[endIndex]!.end) endIndex++;
    const last = segments[endIndex]!;
    const range = new Range();
    range.setStart(segment.node, match.index - segment.offset);
    range.setEnd(last.node, end - last.offset);
    yield range;
  }
}

export function searchJournal(view: HTMLElement, query: string) {
  const pattern = new RegExp(query.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&"), "giu");
  const groups: Matches[] = [];
  let total = 0;
  for (const element of view.querySelectorAll("[data-terminal-text]")) {
    const text = element.textContent;
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    if (!match) continue;
    const segments: Segment[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let offset = 0;
    for (
      let node = walker.nextNode() as Text | null;
      node;
      node = walker.nextNode() as Text | null
    ) {
      if (!node.length) continue;
      segments.push({ node, offset, end: offset + node.length });
      offset += node.length;
    }
    for (const [segmentIndex, { node, end }] of segments.entries()) {
      if (!match || match.index >= end) continue;
      const first = match.index;
      let count = 0;
      while (match && match.index < end) {
        count++;
        match = pattern.exec(text);
      }
      groups.push({ element: node.parentElement!, text, segments, segmentIndex, first, count });
      total += count;
    }
  }

  // Paint chunks near the viewport. Counts and navigation include closed stdin
  // and text outside the viewport.
  const painted = new Map<Element, Range[]>();
  const byElement = new Map<Element, Matches[]>();
  for (const group of groups) {
    const siblings = byElement.get(group.element);
    if (siblings) siblings.push(group);
    else byElement.set(group.element, [group]);
  }
  const highlight = new Highlight();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        for (const range of painted.get(target) ?? []) highlight.delete(range);
        painted.delete(target);
        if (!isIntersecting) continue;
        const visible = byElement.get(target)!.flatMap((group) => [...ranges(group, pattern)]);
        for (const range of visible) highlight.add(range);
        painted.set(target, visible);
      }
    },
    { root: view, rootMargin: "40px" },
  );
  CSS.highlights.set("terminal-matches", highlight);
  for (const element of byElement.keys()) observer.observe(element);

  return {
    total,
    at(index: number) {
      for (const group of groups) {
        if (index < group.count) {
          for (const range of ranges(group, pattern)) {
            if (index-- === 0) return range;
          }
          return;
        }
        index -= group.count;
      }
    },
    dispose() {
      observer.disconnect();
      CSS.highlights.delete("terminal-matches");
      CSS.highlights.delete("terminal-current");
    },
  };
}
