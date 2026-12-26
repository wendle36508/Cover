// no-photo.js - what shows for a dog or program that has no photo yet: a plain tile that says so,
// never someone else's photo (Dec 26, 2026).

const TILE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 800"><rect width="600" height="800" fill="#47573A"/><text x="300" y="140" text-anchor="middle" font-family="DM Sans, Arial, sans-serif" font-size="34" font-weight="600" fill="#F4EFE6">Photo coming soon</text></svg>`;

export const NO_PHOTO = `data:image/svg+xml,${encodeURIComponent(TILE)}`;
