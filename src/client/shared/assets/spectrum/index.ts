// Original KeeCo Spectrum artwork; retain the exported geometry and colors.
// https://www.figma.com/design/1vTa87nzT7a1nUJPffhqSR?node-id=0-1
import artwork0 from './home-24.svg';
import artwork1 from './chat-24.svg';
import artwork2 from './project-24.svg';
import artwork3 from './task-24.svg';
import artwork4 from './calendar-24.svg';
import artwork5 from './favorite-24.svg';
import artwork6 from './agent-24.svg';
import artwork7 from './model-24.svg';
import artwork8 from './skill-24.svg';
import artwork9 from './workflow-24.svg';
import artwork10 from './plugin-24.svg';
import artwork11 from './memory-24.svg';
import artwork14 from './knowledge-24.svg';
import artwork15 from './connection-24.svg';
import artwork17 from './mobile-24.svg';
import artwork18 from './cloud-24.svg';
import artwork19 from './database-24.svg';
import artwork20 from './profile-24.svg';
import artwork21 from './team-24.svg';
import artwork22 from './workspace-24.svg';
import artwork23 from './notification-24.svg';
import artwork24 from './billing-24.svg';
import artwork25 from './settings-24.svg';
import artwork26 from './key-24.svg';
import artwork27 from './audit-24.svg';
import artwork28 from './browser-24.svg';
import artwork29 from './computer-control-24.svg';
import artwork30 from './whiteboard-24.svg';
import artwork31 from './meeting-24.svg';
import artwork32 from './office-24.svg';
import artwork34 from './mcp-24.svg';
import artwork35 from './acp-24.svg';
import artwork36 from './agent-package-24.svg';
import artwork37 from './webpage-24.svg';
import artwork38 from './bookmark-24.svg';
import artwork39 from './dataset-24.svg';
import artwork41 from './collection-24.svg';
import artwork42 from './meeting-notes-24.svg';
import artwork44 from './convert-24.svg';
import artwork45 from './shield-24.svg';
import artwork46 from './lock-24.svg';
import artwork47 from './search-24.svg';
import artwork48 from './history-24.svg';
import artwork49 from './run-24.svg';
import artwork107 from './menu-24.svg';

export interface SpectrumArtwork {
  src: string;
  size: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export const spectrumArtwork = {
  acp: [{ src: artwork35, size: 24, x: 1.5, y: 4.0008, width: 21.0, height: 16.0 }],
  agent: [{ src: artwork6, size: 24, x: 3.0, y: 1.5, width: 18.0, height: 19.5 }],
  'agent-package': [
    { src: artwork36, size: 24, x: 2.5008, y: 1.9992, width: 20.5003, height: 21.75 }
  ],
  audit: [{ src: artwork27, size: 24, x: 4.0008, y: 1.9992, width: 18.75, height: 20.75 }],
  billing: [{ src: artwork24, size: 24, x: 2.5008, y: 1.9992, width: 16.75, height: 20.0 }],
  bookmark: [{ src: artwork38, size: 24, x: 6.0, y: 1.9992, width: 12.0, height: 20.0 }],
  browser: [{ src: artwork28, size: 24, x: 1.5, y: 3.4992, width: 21.5, height: 17.5 }],
  calendar: [{ src: artwork4, size: 24, x: 3.0, y: 3.0, width: 18.0, height: 19.0 }],
  chat: [{ src: artwork1, size: 24, x: 1.9752, y: 4.5, width: 18.5251, height: 17.5 }],
  cloud: [{ src: artwork18, size: 24, x: 0.4752, y: 3.5856, width: 23.525, height: 15.9141 }],
  collection: [{ src: artwork41, size: 24, x: 2.5008, y: 1.9992, width: 18.0, height: 19.5 }],
  'computer-control': [{ src: artwork29, size: 24, x: 1.5, y: 2.5008, width: 20.0, height: 19.75 }],
  connection: [{ src: artwork15, size: 24, x: 1.9104, y: 5.904, width: 23.6771, height: 15.6905 }],
  convert: [{ src: artwork44, size: 24, x: 1.5, y: 2.5008, width: 21.0, height: 20.5 }],
  database: [{ src: artwork19, size: 24, x: 3.0, y: 2.5008, width: 18.0, height: 19.75 }],
  dataset: [{ src: artwork39, size: 24, x: 1.9992, y: 1.9992, width: 20.0, height: 20.0 }],
  favorite: [{ src: artwork5, size: 24, x: 1.9992, y: 2.5008, width: 20.0, height: 19.0 }],
  history: [{ src: artwork48, size: 24, x: 2.5008, y: 3.4992, width: 20.8888, height: 19.5 }],
  home: [{ src: artwork0, size: 24, x: 3.4992, y: 4.0008, width: 17.0, height: 17.0 }],
  key: [{ src: artwork26, size: 24, x: 1.9992, y: 2.5008, width: 20.5, height: 19.0 }],
  knowledge: [{ src: artwork14, size: 24, x: 2.5008, y: 3.7728, width: 19.0, height: 17.4773 }],
  lock: [{ src: artwork46, size: 24, x: 3.4992, y: 1.9992, width: 17.0, height: 21.25 }],
  mcp: [{ src: artwork34, size: 24, x: 1, y: 2, width: 22, height: 20 }],
  meeting: [{ src: artwork31, size: 24, x: 1.9992, y: 4.5, width: 20.0, height: 15.0 }],
  'meeting-notes': [{ src: artwork42, size: 24, x: 3.4992, y: 1.9992, width: 17.5, height: 19.5 }],
  memory: [{ src: artwork11, size: 24, x: 3.1776, y: 3.6096, width: 17.6469, height: 17.8911 }],
  menu: [{ src: artwork107, size: 24, x: 3.0, y: 3.0, width: 18.0, height: 18.0 }],
  mobile: [{ src: artwork17, size: 24, x: 6.0, y: 1.5, width: 12.5, height: 21.0 }],
  model: [{ src: artwork7, size: 24, x: 3.0, y: 2.5008, width: 18.0, height: 20.0 }],
  notification: [{ src: artwork23, size: 24, x: 2.5008, y: 2.5008, width: 19.75, height: 20.75 }],
  office: [{ src: artwork32, size: 24, x: 2.5008, y: 1.9992, width: 19.0, height: 19.5 }],
  plugin: [{ src: artwork10, size: 24, x: 2, y: 1.5, width: 20, height: 20 }],
  profile: [{ src: artwork20, size: 24, x: 3.0, y: 2.5008, width: 18.0, height: 19.0 }],
  project: [{ src: artwork2, size: 24, x: 2.5008, y: 4.9992, width: 19.0, height: 16.001 }],
  run: [{ src: artwork49, size: 24, x: 1.9992, y: 1.9992, width: 20.0, height: 20.0 }],
  search: [{ src: artwork47, size: 24, x: 3.0, y: 3.0, width: 19.75, height: 19.75 }],
  settings: [{ src: artwork25, size: 24, x: 1.0008, y: 1.9992, width: 21.5, height: 21.0 }],
  shield: [{ src: artwork45, size: 24, x: 3.4992, y: 1.9992, width: 17.0, height: 20.5 }],
  skill: [{ src: artwork8, size: 24, x: 1, y: 2.5, width: 22, height: 19 }],
  task: [{ src: artwork3, size: 24, x: 4.9992, y: 2.5008, width: 14.5, height: 19.0 }],
  team: [{ src: artwork21, size: 24, x: 1.5, y: 3.4992, width: 21.0, height: 18.0 }],
  webpage: [{ src: artwork37, size: 24, x: 1.5, y: 3.4992, width: 21.5, height: 17.5 }],
  whiteboard: [{ src: artwork30, size: 24, x: 1.9992, y: 2.5008, width: 20.0, height: 20.7501 }],
  workflow: [{ src: artwork9, size: 24, x: 1.5, y: 1.9992, width: 21.0, height: 20.5 }],
  workspace: [{ src: artwork22, size: 24, x: 4.0008, y: 2.5008, width: 17.5, height: 19.5 }]
} satisfies Record<string, SpectrumArtwork[]>;
