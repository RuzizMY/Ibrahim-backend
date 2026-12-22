import { describe, expect, it } from 'vitest'
import {
  MANAGED_TAG,
  instanceTypeAllowed,
  isRoleArn,
  mintExternalId,
  provisioningPolicy,
  provisioningTemplate,
  quickCreateUrl,
} from '../src/modules/cloud-servers/aws-grant.js'
import { isStandardFamily, judgePreflight, type PreflightFacts } from '../src/modules/cloud-servers/preflight.js'
import { priceFor, userDataFor } from '../src/modules/cloud-servers/service.js'

/**
 * docs/PLAN.md §7A N2 — the first cloud write path. The grant, the preflight and the
 * price are pure and tested here; the AWS calls and the approval state machine need an
 * account and a database (not run here).
 */

type Statement = { Sid: string; Action: string[]; Resource: string | string[]; Condition?: Record<string, Record<string, unknown>> }
const statements = () => (provisioningPolicy().Statement as Statement[])

describe('provisioning grant (N2)', () => {
  it('lets every changing action touch only what carries the managed tag', () => {
    const changing = statements().find((s) => s.Sid === 'ChangeOnlyManaged')!
    expect(changing.Action).toEqual(expect.arrayContaining(['ec2:TerminateInstances', 'ec2:DeleteSecurityGroup', 'ec2:AuthorizeSecurityGroupIngress']))
    expect(changing.Condition?.StringEquals).toEqual({ [`ec2:ResourceTag/${MANAGED_TAG}`]: 'true' })
  })

  it('creates an instance only tagged managed and only of a catalog family', () => {
    const create = statements().find((s) => s.Sid === 'CreateManagedInstance')!
    expect(create.Resource).toBe('arn:aws:ec2:*:*:instance/*')
    expect(create.Condition?.StringEquals).toEqual({ [`aws:RequestTag/${MANAGED_TAG}`]: 'true' })
    expect(create.Condition?.StringLike).toEqual({ 'ec2:InstanceType': ['t3.*', 'c6i.*', 'm6i.*'] })
  })

  it('tags only while creating, so an existing resource can never be tagged into scope', () => {
    const tag = statements().find((s) => s.Sid === 'TagOnlyWhileCreating')!
    expect(tag.Condition?.StringEquals).toEqual({ 'ec2:CreateAction': ['RunInstances', 'CreateSecurityGroup'] })
  })

  it('grants no IAM, no S3 and no wildcard write', () => {
    const actions = statements().flatMap((s) => s.Action)
    expect(actions.some((a) => a.startsWith('iam:') || a.startsWith('s3:'))).toBe(false)
    expect(actions.filter((a) => a.includes('*'))).toEqual(['ec2:Describe*'])
  })

  it('the template trusts one principal, only with the external id', () => {
    const t = JSON.parse(provisioningTemplate()) as {
      Resources: { ProvisioningRole: { Properties: { AssumeRolePolicyDocument: { Statement: Array<{ Condition: unknown; Principal: unknown }> } } } }
    }
    const [trust] = t.Resources.ProvisioningRole.Properties.AssumeRolePolicyDocument.Statement
    expect(trust!.Principal).toEqual({ AWS: { Ref: 'PlatformPrincipalArn' } })
    expect(trust!.Condition).toEqual({ StringEquals: { 'sts:ExternalId': { Ref: 'ExternalId' } } })
  })

  it('a quick-create link needs a template published to S3', () => {
    const args = { region: 'us-east-1', principalArn: 'arn:aws:iam::111111111111:role/ibrahim', externalId: mintExternalId() }
    expect(quickCreateUrl({ ...args, templateUrl: '' })).toBeNull()
    const url = quickCreateUrl({ ...args, templateUrl: 'https://b.s3.amazonaws.com/t.json' })!
    expect(url).toContain('us-east-1.console.aws.amazon.com/cloudformation')
    expect(url).toContain(`param_ExternalId=${args.externalId}`)
  })

  it('reads a role ARN and an allowed instance type strictly', () => {
    expect(isRoleArn('arn:aws:iam::123456789012:role/ibrahim-provisioning-Role-1AB')).toBe(true)
    expect(isRoleArn('arn:aws:iam::123456789012:user/bob')).toBe(false)
    expect(isRoleArn('arn:aws:iam::12345:role/x')).toBe(false)
    expect(instanceTypeAllowed('t3.medium')).toBe(true)
    expect(instanceTypeAllowed('c6i.2xlarge')).toBe(true)
    expect(instanceTypeAllowed('p4d.24xlarge')).toBe(false)
    expect(instanceTypeAllowed('t3a.micro')).toBe(false)
  })
})

const facts = (over: Partial<PreflightFacts> = {}): PreflightFacts => ({
  region: 'us-east-1',
  instanceType: 't3.medium',
  requestedVcpu: 2,
  quotaVcpu: 32,
  quotaError: null,
  usedVcpu: 4,
  usageError: null,
  offeredZones: ['us-east-1a', 'us-east-1b'],
  defaultVpcId: 'vpc-1',
  subnetIds: ['subnet-a'],
  imageId: 'ami-123',
  imageError: null,
  ...over,
})

describe('quota preflight (N2)', () => {
  it('passes with room and plans the create', () => {
    const r = judgePreflight(facts())
    expect(r.ok).toBe(true)
    expect(r.plan).toEqual({ subnetId: 'subnet-a', imageId: 'ami-123', vpcId: 'vpc-1' })
  })

  it('refuses over the vCPU quota with the limit named and how to raise it', () => {
    const r = judgePreflight(facts({ quotaVcpu: 5, usedVcpu: 4 }))
    expect(r.ok).toBe(false)
    expect(r.plan).toBeNull()
    const q = r.checks.find((c) => c.id === 'quota')!
    expect(q.detail).toContain('4 of the 5 allowed')
    expect(q.fix).toContain('servicequotas')
  })

  it('an unread quota is a refusal, never room', () => {
    const r = judgePreflight(facts({ quotaVcpu: null, quotaError: 'AccessDeniedException: no' }))
    expect(r.ok).toBe(false)
    expect(r.checks.find((c) => c.id === 'quota')!.detail).toContain('AccessDenied')
  })

  it('names a missing default VPC with the command that makes one', () => {
    const r = judgePreflight(facts({ defaultVpcId: null, subnetIds: [] }))
    expect(r.checks.find((c) => c.id === 'network')!.fix).toBe('aws ec2 create-default-vpc --region us-east-1')
  })

  it('refuses a type the region does not offer', () => {
    expect(judgePreflight(facts({ offeredZones: [], subnetIds: [] })).checks.find((c) => c.id === 'offering')!.ok).toBe(false)
  })

  it('counts T, C and M against the standard quota', () => {
    expect(['t3.micro', 'c6i.large', 'm6i.xlarge'].every(isStandardFamily)).toBe(true)
    expect(isStandardFamily('g5.xlarge')).toBe(false)
  })
})

describe('create details (N2)', () => {
  it('prices instance + disk from the catalog and says so', () => {
    const p = priceFor('t3.medium', 'us-east-1')
    // 0.0416 × 730 = 30.37, + 30 GB × $0.08 = 2.40
    expect(p.monthlyUsd).toBe(32.77)
    expect(p.note).toContain('list price')
  })

  it('a region the catalog does not price is not priced, never free', () => {
    expect(priceFor('t3.medium', 'eu-west-1').monthlyUsd).toBeNull()
  })

  it('user data only runs the install command with the join token', () => {
    // private edition: the ordinary agent installer, not the public `/install` server installer
    const ud = userDataFor('https://plane.example/api/v1', 'ibrjoin_abc')
    expect(ud.startsWith('#!/bin/sh\n')).toBe(true)
    expect(ud).toContain('curl -fsSL https://plane.example/api/v1/agent/install.sh | sh -s -- --url https://plane.example/api/v1 --join-token ibrjoin_abc')
  })
})
