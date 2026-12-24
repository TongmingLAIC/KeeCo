import type { WebSkillSourceProvider } from '../../../composition/slots/web.skill-source.js';
import { communitySkillSource } from '../sites.js';

const value: WebSkillSourceProvider = ({ skillHub, pluginCommunity }) =>
  skillHub
    ? skillHub.sources.flatMap(({ publishOrigin, ...source }) =>
        source.key === 'community'
          ? [
              {
                ...source,
                linkedPublisher: true,
                ...(publishOrigin
                  ? {
                      publishOrigin: communitySkillSource({ ...source, publishOrigin })
                        .publishOrigin
                    }
                  : {})
              }
            ]
          : []
      )
    : [{ ...communitySkillSource(pluginCommunity), linkedPublisher: true }];
export default { order: 0, value };
