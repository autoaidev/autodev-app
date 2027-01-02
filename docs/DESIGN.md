# Design approach

The desktop app keeps a running agent visible while you switch screens.

- A live terminal stays mounted. Closing its view ends the process, so screens that hold a session hide it with CSS instead of removing it from the tree.
- Navigation and office commands go through one typed action layer, not ad-hoc window events. The review of that structure is in [redesign/ARCHITECTURE-REVIEW.md](redesign/ARCHITECTURE-REVIEW.md).
- Color, spacing, and type come from one token stylesheet. Screen-level layout is in [redesign/DESIGN-SPEC.md](redesign/DESIGN-SPEC.md). How the current windows map onto real IPC is in [redesign/CURRENT-APP.md](redesign/CURRENT-APP.md).

These notes describe the product. They do not record machines, accounts, or deploy steps.
