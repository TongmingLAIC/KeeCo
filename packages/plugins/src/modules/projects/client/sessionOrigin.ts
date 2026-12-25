import { projectIdSchema } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
export function projectOrigin(path: string) {
  const project = /^\/projects\?project=([a-f0-9-]+)$/.exec(path);
  if (path === '/projects' || (project && projectIdSchema.safeParse(project[1]).success))
    return { label: interfaceCopy('返回项目'), preserveOnMobile: true };
}
