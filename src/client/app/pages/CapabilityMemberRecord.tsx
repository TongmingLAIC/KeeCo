import { PluginMemberTags } from './PluginMemberTags';
import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { PluginDetailLayout } from '@keeco/components/advanced/market/PluginDetailLayout';
import { Button } from '@keeco/components/basic';
import { useAuth } from '@keeco/shared/auth';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { packageAttribution } from './pluginLibraryPresentation';
import { CapabilitySourceTag } from './CapabilitySourceTag';
import { FrameworkSkills } from './FrameworkSkills';
import { PluginCatalogStatus } from './PluginCatalogStatus';
import { PluginEnableSwitch } from './PluginEnableSwitch';
import { describeInstall, type PluginInstallControl } from './pluginEnablement';
import { PluginMemberContent } from './PluginMemberList';
import { StandardPluginManagement } from './StandardPluginManagement';
import type { InventoryRow } from './capabilityInventory';

export function StandaloneSkillRecord({
  row,
  onBack,
  onInstall,
  busy,
  installation,
  onEnable
}: {
  row: InventoryRow;
  onBack(): void;
  onInstall(): void;
  busy: boolean;
  installation?: PluginInstallControl;
  onEnable?(enabled: boolean): void;
}) {
  const { member, pkg, installationId } = row;
  const { user } = useAuth();
  if (!member) return null;
  return (
    <div className="plugin-record">
      <PluginDetailLayout
        name={row.name}
        resourceKind="skill"
        description={row.summary}
        references={member.references}
        publisher={
          row.sourceHref.startsWith('/market/skills') ? (
            <CapabilitySourceTag source={row.source} to={row.sourceHref} />
          ) : (
            row.source
          )
        }
        icon={<CapabilityCatalogMark category="skills" src={member.icon ?? pkg.icon} />}
        onBack={onBack}
        backLabel={copy('返回技能目录')}
        backInlineLabel={copy('技能')}
        titleTags={
          <>
            <PluginCatalogStatus state={row.state} />
            <PluginMemberTags tags={member.localizedTags} />
          </>
        }
        facts={pkg.originalVersion ? [{ label: copy('版本'), value: pkg.originalVersion }] : []}
        actions={
          installation && onEnable ? (
            <PluginEnableSwitch
              row={describeInstall(installation, pkg.hostRequirement)}
              name={row.name}
              busy={busy}
              onChange={onEnable}
            />
          ) : (
            !installationId && (
              <Button disabled={busy} onClick={onInstall}>
                {copy('安装')}
              </Button>
            )
          )
        }
      >
        <PluginMemberContent member={member} pkg={pkg} kind="skill" />
        {user?.kind === 'local-owner' && (
          <FrameworkSkills
            owner={'local-owner:' + user.ownerId}
            detail={{
              packageId: pkg.packageId,
              components: pkg.components.filter(
                (c) => c.id === member.key || c.name === member.key || c.id === member.linkComponent
              )
            }}
          />
        )}
        {installationId && (
          <StandardPluginManagement
            packageKey={pkg.packageKey}
            installationId={installationId}
            digest={pkg.digest}
            showConnectionEditors={false}
            hideToggle={!!installation && !!onEnable}
          />
        )}
      </PluginDetailLayout>
    </div>
  );
}

export function CapabilityMemberSection({
  rows,
  category,
  heading,
  href,
  context,
  busy = false,
  installationFor,
  onEnable
}: {
  rows: InventoryRow[];
  category: 'skills' | 'mcp';
  heading: string;
  href(row: InventoryRow): string;
  context(key: string): { pluginFocus: string; pluginScroll: number };
  busy?: boolean;
  installationFor?(row: InventoryRow): PluginInstallControl | undefined;
  onEnable?(row: InventoryRow, enabled: boolean): void;
}) {
  const language = useInterfaceLanguage();
  return (
    <CapabilityList title={heading}>
      {rows.map((row) => {
        const attribution = packageAttribution(row.pkg, language);
        return (
          <CapabilityListItem
            key={row.key}
            name={row.name}
            icon={
              <CapabilityCatalogMark category={category} src={row.member?.icon ?? row.pkg.icon} />
            }
            link={{ to: href(row), state: context(row.key) }}
            meta={
              attribution || row.member?.localizedTags ? (
                <>
                  {attribution && <span className="capability-item-origin">{attribution}</span>}
                  {row.member?.localizedTags && (
                    <PluginMemberTags tags={row.member.localizedTags} />
                  )}
                </>
              ) : undefined
            }
            focusKey={row.key}
            identifier={row.slug !== row.name ? row.slug : undefined}
            description={row.summary}
            actions={
              installationFor &&
              onEnable &&
              installationFor(row) && (
                <PluginEnableSwitch
                  row={describeInstall(installationFor(row)!, row.pkg.hostRequirement)}
                  name={row.name}
                  busy={busy}
                  onChange={(enabled) => onEnable(row, enabled)}
                />
              )
            }
            source={
              row.standaloneSkill && !row.sourceHref.startsWith('/market/skills') ? (
                row.source
              ) : (
                <CapabilitySourceTag source={row.source} to={row.sourceHref} />
              )
            }
          />
        );
      })}
    </CapabilityList>
  );
}
