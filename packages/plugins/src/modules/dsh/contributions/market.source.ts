import { createHash } from 'node:crypto';
import { parseDshMarketIndex, dshInstallSource, verifyDshBundleSource } from '@keeco/imports';
import type { MarketSource } from '../../../composition/slots/market.source.js';

const source: MarketSource = {
  id: 'dsh',
  default: true,
  parse(data, url) {
    const index = parseDshMarketIndex(data, url);
    return {
      index,
      select(name, version) {
        const plugin = index.plugins.find((row) => row.name === name);
        return plugin && dshInstallSource(plugin, version);
      }
    };
  },
  async adapt(source, files) {
    const manifest = JSON.parse(
      Buffer.from(files.find((file) => file.path === 'package.json')!.content).toString('utf8')
    );
    const native = verifyDshBundleSource(source, manifest).format === 'keeco';
    const { buildPluginTarget, pluginTargetDigest } =
      await import('../../../compatibility/dsh/client-target.js');
    if (native) {
      const digest = pluginTargetDigest(files);
      return { name: source.name, files, sourceDigest: digest, targetDigest: digest, findings: [] };
    }
    const name = `@keeco-adapted/dsh-${createHash('sha256').update(source.name).digest('hex').slice(0, 24)}`;
    return {
      name,
      ...buildPluginTarget({ files, target: 'keeco', name, version: source.version })
    };
  }
};
export default { order: 0, value: source };
