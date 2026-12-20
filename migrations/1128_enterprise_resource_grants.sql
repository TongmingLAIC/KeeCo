-- keeco-independent-migration
CREATE TABLE enterprise_resource_grants (
  id text PRIMARY KEY CHECK (keeco_is_uuid_v7(id)),
  tenant_id text NOT NULL REFERENCES identity_tenants(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('Agent','Skill','Plugin','Mcp','Workflow')),
  resource_id text NOT NULL CHECK (length(resource_id) BETWEEN 1 AND 512),
  resource_binding text,
  scope text NOT NULL CHECK (scope IN ('tenant','team','user')),
  subject_id text NOT NULL,
  subject_account_id text REFERENCES identity_accounts(id),
  subject_linked_at text,
  granted_by_account_id text NOT NULL REFERENCES identity_accounts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by_account_id text REFERENCES identity_accounts(id),
  CHECK (kind = 'Plugin' OR resource_binding IS NOT NULL),
  CHECK (scope <> 'tenant' OR subject_id = tenant_id),
  CHECK ((scope = 'user') = (subject_account_id IS NOT NULL)),
  CHECK ((scope = 'user') = (subject_linked_at IS NOT NULL)),
  CHECK ((revoked_at IS NULL) = (revoked_by_account_id IS NULL))
);
CREATE UNIQUE INDEX enterprise_resource_grants_live
  ON enterprise_resource_grants (tenant_id,kind,resource_id,scope,subject_id)
  WHERE revoked_at IS NULL;

-- A shared live directory fences both management and dispatch. Built-ins are
-- supplied by the running host and have no installation binding.
CREATE VIEW enterprise_installation_resources (tenant_id,kind,id,name,binding,owner_user_id,created_at) AS
WITH installations AS NOT MATERIALIZED (
  SELECT i.tenant_id,i.id,i.package_id,i.control_version,p.package_key,i.created_at,
         CASE WHEN i.scope_kind='user' THEN i.scope_id END AS owner_user_id
  FROM plugin_installations i
  JOIN plugin_packages p ON p.tenant_id=i.tenant_id AND p.id=i.package_id AND p.status='available'
  LEFT JOIN plugin_standard_revisions r ON r.tenant_id=i.tenant_id AND r.id=p.id
  WHERE ((i.scope_kind='tenant' AND i.scope_id IS NULL) OR
         (i.scope_kind IN ('workspace','user') AND i.scope_id IS NOT NULL))
    AND i.revoked_at IS NULL AND i.desired_state='enabled'
    AND i.observed_state IN ('active','partially_active')
    AND (r.id IS NULL OR (r.record->'owner'->>'kind' IN ('enterprise','team')
      AND r.record->'owner'->>'id'=i.tenant_id))
)
SELECT i.tenant_id,'Plugin',i.id,i.package_key,i.package_id,i.owner_user_id,i.created_at
FROM installations i
UNION ALL
SELECT i.tenant_id,'Mcp',i.id||'/'||c.component_id,i.package_key||' / '||c.component_id,
       a.id||':'||(a.facts->>'revision'),i.owner_user_id,i.created_at
FROM installations i
JOIN plugin_component_admissions c ON c.tenant_id=i.tenant_id AND c.installation_id=i.id
  AND c.package_id=i.package_id AND c.control_version=i.control_version AND c.user_scope_id IS NOT DISTINCT FROM i.owner_user_id
JOIN mcp_installed_bindings b ON b.tenant_id=i.tenant_id AND b.id=c.resource_id AND b.state='ready'
  AND b.facts->>'packageKey'=i.package_key AND b.facts#>>'{context,installationId}'=i.id
  AND b.facts#>>'{context,packageId}'=i.package_id AND b.facts#>>'{context,component,id}'=c.component_id
  AND b.facts#>>'{context,revisionDigest}'=c.package_digest
  AND b.facts#>>'{context,controlVersion}'=i.control_version::text
JOIN mcp_installed_approvals a ON a.tenant_id=i.tenant_id AND a.id=b.facts->>'approvalId'
  AND a.facts->>'status'='approved' AND a.facts->>'revision'=b.facts->>'approvalRevision'
  AND a.facts->>'installationId'=i.id AND a.facts->>'componentId'=c.component_id
  AND a.facts->>'packageDigest'=c.package_digest
  AND (i.owner_user_id IS NULL OR (a.facts#>>'{principal,subjectKind}'='user'
    AND a.facts#>>'{principal,subjectId}'=i.owner_user_id));

CREATE VIEW enterprise_grant_resources (tenant_id,kind,id,name,binding) AS
(SELECT DISTINCT ON (a.tenant_id,a.id) a.tenant_id,'Agent'::text,a.id,
   COALESCE(v.canonical_spec#>>'{metadata,name,zh}',v.canonical_spec#>>'{metadata,name,en}',
     v.canonical_spec#>>'{metadata,name}',a.id),a.id
FROM agents a
JOIN agent_releases r ON r.tenant_id=a.tenant_id AND r.agent_id=a.id AND r.audience='store'
JOIN agent_revisions v ON v.tenant_id=r.tenant_id AND v.agent_id=a.id
  AND v.id=r.revision_id AND v.revision_digest=r.revision_digest
JOIN agent_admission_decisions d ON d.tenant_id=v.tenant_id AND d.agent_id=a.id AND d.id=v.decision_id
  AND d.candidate_id=v.candidate_id AND d.outcome='approved'
WHERE NOT EXISTS (SELECT FROM agent_release_revocations x WHERE x.tenant_id=a.tenant_id AND x.release_id=r.id)
  AND NOT EXISTS (SELECT FROM agent_admission_decisions x WHERE x.tenant_id=a.tenant_id
    AND x.supersedes_decision_id=d.id AND x.outcome='revoked')
ORDER BY a.tenant_id,a.id,r.created_at DESC,r.id DESC)
UNION ALL
SELECT s.tenant_id,'Skill',s.id,COALESCE(s.name->>'zh',s.name->>'en',s.key),s.id
FROM skills s JOIN skill_revisions r ON r.tenant_id=s.tenant_id AND r.skill_id=s.id AND r.id=s.latest_revision_id
LEFT JOIN standard_skill_owners o ON o.tenant_id=s.tenant_id AND o.revision_id=r.id
WHERE s.status='active' AND s.latest_revision_status='ready' AND NOT s.latest_revision_revoked
  AND r.status='ready' AND NOT r.revoked
  AND NOT EXISTS (SELECT FROM skill_revision_revocations x WHERE x.tenant_id=s.tenant_id AND x.revision_id=r.id)
  AND (o.installation_id IS NULL OR (o.state='active' AND EXISTS (
    SELECT FROM enterprise_installation_resources i WHERE i.tenant_id=s.tenant_id
      AND i.kind='Plugin' AND i.owner_user_id IS NULL AND i.id=o.installation_id)))
UNION ALL
SELECT w.tenant_id,'Workflow',w.id,COALESCE(w.name->>'zh',w.name->>'en',w.id),w.id
FROM workflows w WHERE EXISTS (
  SELECT FROM workflow_production_releases r
  WHERE r.tenant_id=w.tenant_id AND r.workflow_id=w.id
    AND NOT EXISTS (SELECT FROM workflow_release_revocations x WHERE x.tenant_id=w.tenant_id AND x.release_id=r.id))
UNION ALL
SELECT i.owner_id,'Plugin',i.id,p.name,r.id
FROM plugin_resource_installations i
JOIN plugin_resource_items p ON p.id=i.item_id AND p.kind IN ('plugin','external-app')
JOIN plugin_resource_install_revisions r ON r.installation_id=i.id AND r.id=i.record_json::jsonb->>'effectiveRevisionId'
WHERE i.owner_kind='enterprise' AND i.record_json::jsonb->>'desiredState'='enabled'
  AND i.record_json::jsonb->>'realizationState'='ready' AND i.record_json::jsonb->>'admissionOpen'='true'
UNION ALL
SELECT tenant_id,kind,id,name,binding FROM enterprise_installation_resources
WHERE owner_user_id IS NULL;
