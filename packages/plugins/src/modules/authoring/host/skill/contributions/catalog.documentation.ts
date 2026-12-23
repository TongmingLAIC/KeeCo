import { authoringDocumentation } from '../../documentation.js';
import { creator, optimizer } from './host.profile.js';

export default { order: 20, value: [creator, optimizer].map(authoringDocumentation) };
