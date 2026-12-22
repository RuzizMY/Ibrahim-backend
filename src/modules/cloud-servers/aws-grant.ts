import { randomBytes } from 'node:crypto'

/**
 * docs/PLAN.md §7A N2 — the exact grant a customer gives us to create servers in their
 * AWS account, and nothing wider.
 *
 * One CloudFormation stack makes one IAM role. The role trusts ONE principal (the
 * platform's own identity, `AWS_PROVISIONING_PRINCIPAL_ARN`) and only with the external
 * id minted for this account, so another Ibrahim workspace that learns the role ARN
 * still cannot assume it (the confused-deputy rule).
 *
 * What the role may do is scoped to resources carrying `ibrahim:managed = true`:
 *
 *   - read: Describe*, the EC2 vCPU quota, and the public Ubuntu AMI parameter;
 *   - create: an instance or a security group ONLY when the request tags it managed
 *     (`aws:RequestTag`), and an instance only of the families the price catalog prices;
 *   - tag: only while creating (`ec2:CreateAction`), so it can never tag an existing
 *     resource of theirs into scope;
 *   - change or delete: only what already carries the tag (`ec2:ResourceTag`).
 *
 * So the worst this role can do to a resource it did not create is look at it.
 */

export const MANAGED_TAG = 'ibrahim:managed'
export const WORKSPACE_TAG = 'ibrahim:workspace'
export const APP_TAG = 'ibrahim:app'
export const ENV_TAG = 'ibrahim:env'
export const SERVER_TAG = 'ibrahim:server'

/** Instance families the catalog prices — the role refuses any other type. */
export const ALLOWED_INSTANCE_PATTERNS = ['t3.*', 'c6i.*', 'm6i.*'] as const

/** Ubuntu 24.04 LTS, amd64, gp3 — Canonical's public SSM parameter, never a hard-coded AMI id. */
export const UBUNTU_AMI_PARAMETER = '/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id'

export const STACK_NAME = 'ibrahim-provisioning'

/** 32 hex characters: AWS allows 2–1224 of `[\w+=,.@:/-]`. */
export const mintExternalId = (): string => `ibr-${randomBytes(16).toString('hex')}`

/** The role's permissions as an IAM policy document (also shown on the connect screen). */
export function provisioningPolicy(): Record<string, unknown> {
  const managed = { [`ec2:ResourceTag/${MANAGED_TAG}`]: 'true' }
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'Read',
        Effect: 'Allow',
        Action: ['ec2:Describe*', 'servicequotas:GetServiceQuota', 'servicequotas:GetAWSDefaultServiceQuota'],
        Resource: '*',
      },
      {
        Sid: 'ReadUbuntuImage',
        Effect: 'Allow',
        Action: ['ssm:GetParameter'],
        Resource: 'arn:aws:ssm:*::parameter/aws/service/canonical/*',
      },
      {
        Sid: 'CreateManagedInstance',
        Effect: 'Allow',
        Action: ['ec2:RunInstances'],
        Resource: 'arn:aws:ec2:*:*:instance/*',
        Condition: {
          StringEquals: { [`aws:RequestTag/${MANAGED_TAG}`]: 'true' },
          StringLike: { 'ec2:InstanceType': [...ALLOWED_INSTANCE_PATTERNS] },
        },
      },
      {
        // the pieces an instance is launched WITH; none of them is changed by a launch
        Sid: 'LaunchWith',
        Effect: 'Allow',
        Action: ['ec2:RunInstances'],
        Resource: [
          'arn:aws:ec2:*::image/*',
          'arn:aws:ec2:*:*:subnet/*',
          'arn:aws:ec2:*:*:network-interface/*',
          'arn:aws:ec2:*:*:volume/*',
          'arn:aws:ec2:*:*:security-group/*',
        ],
      },
      {
        Sid: 'CreateManagedSecurityGroup',
        Effect: 'Allow',
        Action: ['ec2:CreateSecurityGroup'],
        Resource: 'arn:aws:ec2:*:*:security-group/*',
        Condition: { StringEquals: { [`aws:RequestTag/${MANAGED_TAG}`]: 'true' } },
      },
      {
        Sid: 'CreateSecurityGroupInVpc',
        Effect: 'Allow',
        Action: ['ec2:CreateSecurityGroup'],
        Resource: 'arn:aws:ec2:*:*:vpc/*',
      },
      {
        Sid: 'TagOnlyWhileCreating',
        Effect: 'Allow',
        Action: ['ec2:CreateTags'],
        Resource: '*',
        Condition: { StringEquals: { 'ec2:CreateAction': ['RunInstances', 'CreateSecurityGroup'] } },
      },
      {
        Sid: 'ChangeOnlyManaged',
        Effect: 'Allow',
        Action: [
          'ec2:TerminateInstances',
          'ec2:StopInstances',
          'ec2:StartInstances',
          // docs/PLAN.md §7A N3 — resize (stop → change type → start); a stack made before
          // N3 lacks it and the resize says to update the stack
          'ec2:ModifyInstanceAttribute',
          'ec2:AuthorizeSecurityGroupIngress',
          'ec2:DeleteSecurityGroup',
        ],
        Resource: '*',
        Condition: { StringEquals: managed },
      },
    ],
  }
}

/** The CloudFormation template (JSON is valid YAML, and needs no serializer). */
export function provisioningTemplate(): string {
  const template = {
    AWSTemplateFormatVersion: '2010-09-09',
    Description:
      'Ibrahim: lets one Ibrahim workspace create, and later delete, servers tagged ibrahim:managed=true in this account. Delete this stack to revoke.',
    Parameters: {
      PlatformPrincipalArn: { Type: 'String', Description: 'The Ibrahim identity allowed to assume this role' },
      ExternalId: { Type: 'String', NoEcho: true, Description: 'Unique to your Ibrahim workspace account' },
    },
    Resources: {
      ProvisioningRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          Description: 'Ibrahim provisioning — scoped to resources tagged ibrahim:managed=true',
          MaxSessionDuration: 3600,
          AssumeRolePolicyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Principal: { AWS: { Ref: 'PlatformPrincipalArn' } },
                Action: 'sts:AssumeRole',
                Condition: { StringEquals: { 'sts:ExternalId': { Ref: 'ExternalId' } } },
              },
            ],
          },
          Policies: [{ PolicyName: 'ibrahim-provisioning', PolicyDocument: provisioningPolicy() }],
          Tags: [{ Key: MANAGED_TAG, Value: 'true' }],
        },
      },
    },
    Outputs: {
      RoleArn: { Description: 'Paste this into Ibrahim', Value: { 'Fn::GetAtt': ['ProvisioningRole', 'Arn'] } },
    },
  }
  return `${JSON.stringify(template, null, 2)}\n`
}

/**
 * The console link that opens "Create stack" with everything filled in. CloudFormation
 * takes a `templateURL` only from S3, so without one published there is no link — the
 * caller offers the template as a download instead.
 */
export function quickCreateUrl(args: {
  region: string
  templateUrl: string
  principalArn: string
  externalId: string
}): string | null {
  if (!args.templateUrl) return null
  const q = new URLSearchParams({
    templateURL: args.templateUrl,
    stackName: STACK_NAME,
    param_PlatformPrincipalArn: args.principalArn,
    param_ExternalId: args.externalId,
  })
  return `https://${args.region}.console.aws.amazon.com/cloudformation/home?region=${encodeURIComponent(args.region)}#/stacks/quickcreate?${q.toString()}`
}

const ROLE_ARN_RE = /^arn:aws(-[a-z]+)*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/
export const isRoleArn = (v: string): boolean => ROLE_ARN_RE.test(v)

/** Instance type allowed by the role's policy (mirrors `ALLOWED_INSTANCE_PATTERNS`). */
export const instanceTypeAllowed = (type: string): boolean =>
  ALLOWED_INSTANCE_PATTERNS.some((p) => type.startsWith(p.slice(0, -1)))
