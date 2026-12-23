const paths = {
  history: "M3 10a9 9 0 1 1 1 7M3 4v6h6m3-3v5l4 2",
  new: "M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7 M10 14l1-4 8-8 3 3-8 8z",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0M16 16l5 5",
  panel: "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1M9 4v16",
  puzzle: "M4 4h6a3 3 0 1 1 6 0h4v5a3 3 0 1 1 0 6v5h-6a3 3 0 1 0-6 0H4v-5a3 3 0 1 0 0-6Z",
  up: "M12 20V4m-7 7 7-7 7 7",
  chat: "M21 14a4 4 0 0 1-4 4H9l-6 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z",
  close: "M6 6l12 12M18 6 6 18",
};

interface IconProps {
  name: keyof typeof paths | "logo";
}

export function Icon({ name }: IconProps) {
  if (name === "logo") {
    return (
      <svg aria-hidden="true" className="workbench-logo" viewBox="0 0 32 32">
        <path fill="currentColor" d="m16 0 14 8v16l-14 8-14-8V8Z" />
        <path
          fill="none"
          stroke="#fff"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          d="m10 11 5 5-5 5m7 0h6"
        />
      </svg>
    );
  }

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
