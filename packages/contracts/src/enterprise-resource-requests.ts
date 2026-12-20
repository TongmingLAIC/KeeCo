export interface EnterpriseRequestResource {
  kind: 'Plugin' | 'Skill' | 'Mcp' | 'Agent';
  resourceId: string;
  binding: string | null;
}

export interface ResourceRequestItem extends EnterpriseRequestResource {
  name: string;
  request?: {
    id: string;
    status: 'pending' | 'rejected';
    reason: string;
    reviewReason?: string;
  };
}

export interface ResourceRequestPreview {
  tenantId: string;
  applicantAccountId: string;
  applicantToken: string;
  canManage: boolean;
  items: ResourceRequestItem[];
  approved?: {
    id: string;
    name: string;
    kind: EnterpriseRequestResource['kind'];
    resourceId: string;
  }[];
}

export interface PendingResourceRequest {
  id: string;
  kind: EnterpriseRequestResource['kind'];
  resourceId: string;
  name: string;
  applicant: string;
  reason: string;
  createdAt: string;
  subjectId: string;
}
