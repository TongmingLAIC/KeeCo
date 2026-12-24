import { authoringDocumentation } from '../../documentation.js';
import { creator, optimizer } from './host.profile.js';

export default { order: 10, value: [creator, optimizer].map(authoringDocumentation) };
