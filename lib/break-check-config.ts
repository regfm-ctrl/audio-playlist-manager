// Where each studio's RadioBOSS play logs live on Google Drive. Each studio
// writes one CSV per day, named like "2026-12-20.csv", into its own folder.
// (The Google connection is the same one the playlists use.)
export const BREAK_LOG_FOLDERS = {
  Bairnsdale: '1-HpAPvMmMocROAkJeje8Uh28IRFNnHhT',
  'Lakes Entrance': '1nBlrut-Kkyk3bquYn5PBu_MH6viVBsIC',
} as const;
