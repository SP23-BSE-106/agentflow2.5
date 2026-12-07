/**
 * Gmail SMTP adapter for sending mail with a Google app password.
 */

import nodemailer from 'nodemailer'
import { z } from 'zod'

import { IntegrationError } from '../errors'
import { validateIntegrationCredentialFields } from '../credentials'
import { getIntegration, registerIntegration } from '../registry'
import { validateOperationInput } from '../validate'
import type { IntegrationAdapter, IntegrationCallContext, IntegrationResult } from '../types'
import { requireCredentialField } from './shared'

const PROVIDER = 'gmailSmtp'
const EMAIL = z.string().email()
const RECIPIENTS = z.union([EMAIL, z.array(EMAIL).min(1)])

const sendEmailSchema = z.object({
  to: RECIPIENTS,
  cc: RECIPIENTS.optional(),
  bcc: RECIPIENTS.optional(),
  subject: z.string().min(1).max(998).refine((value) => !/[\r\n]/.test(value)),
  text: z.string().min(1),
  html: z.string().optional(),
})

function isAuthFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const smtpError = error as { code?: unknown; responseCode?: unknown }
  return smtpError.code === 'EAUTH' || smtpError.responseCode === 535
}

function isTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const smtpError = error as { code?: unknown }
  return smtpError.code === 'ETIMEDOUT'
}

export const gmailSmtpAdapter: IntegrationAdapter = {
  id: PROVIDER,
  displayName: 'Gmail SMTP',
  logo: '/integrations/gmail.svg',
  category: 'Communication',
  credentialType: 'gmailSmtp',
  auth: { kind: 'smtp' },
  baseUrl: 'smtp://smtp.gmail.com:587',
  webhooks: false,
  maxRetries: 0,
  operations: [
    {
      name: 'sendEmail',
      displayName: 'Send Email',
      description: 'Send an email through Gmail using a saved app password.',
      inputSchema: sendEmailSchema,
      outputSchema: z.object({
        messageId: z.string().optional(),
        acceptedCount: z.number(),
        rejectedCount: z.number(),
      }),
    },
  ],
  validateCredentials(fields) {
    const required = validateIntegrationCredentialFields('gmailSmtp', fields)
    if (!required.ok) return required
    const username = fields.username
    if (typeof username !== 'string' || !EMAIL.safeParse(username.trim()).success) {
      return { ok: false, missing: ['valid Gmail address'] }
    }
    return { ok: true, missing: [] }
  },
  async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
    const adapter = getIntegration(PROVIDER) ?? gmailSmtpAdapter
    const op = adapter.operations.find((candidate) => candidate.name === operation)
    if (!op) {
      throw new IntegrationError(PROVIDER, 'validation', `Gmail SMTP has no operation named "${operation}".`)
    }

    const validated = validateOperationInput(op, input)
    if (!validated.ok) {
      throw new IntegrationError(PROVIDER, 'validation', `Gmail SMTP ${operation}: ${validated.issues.join('; ')}`)
    }
    const credentials = ctx.credentials
    const credentialValidation = adapter.validateCredentials(credentials)
    if (!credentialValidation.ok) {
      throw new IntegrationError(
        PROVIDER,
        'auth',
        `Gmail SMTP credential is missing or invalid: ${credentialValidation.missing.join(', ')}.`,
      )
    }

    const username = requireCredentialField(PROVIDER, credentials, 'username', 'Gmail address')
    const password = requireCredentialField(PROVIDER, credentials, 'appPassword', 'app password').replace(/\s/g, '')
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: username, pass: password },
      logger: false,
      debug: false,
      connectionTimeout: 15_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    })

    const data = sendEmailSchema.parse(validated.data)
    try {
      const sent = await transporter.sendMail({
        from: username,
        to: data.to,
        cc: data.cc,
        bcc: data.bcc,
        subject: data.subject,
        text: data.text,
        html: data.html,
      })
      return {
        data: {
          ...(typeof sent.messageId === 'string' ? { messageId: sent.messageId } : {}),
          acceptedCount: sent.accepted.length,
          rejectedCount: sent.rejected.length,
        },
      }
    } catch (error) {
      if (isAuthFailure(error)) {
        throw new IntegrationError(
          PROVIDER,
          'auth',
          'Gmail SMTP authentication failed. Check the Gmail address and app password.',
        )
      }
      if (isTimeout(error)) {
        throw new IntegrationError(PROVIDER, 'timeout', 'Gmail SMTP connection timed out.')
      }
      throw new IntegrationError(PROVIDER, 'network', 'Gmail SMTP could not send the message.')
    } finally {
      transporter.close()
    }
  },
}

export function registerGmailSmtpAdapter(): void {
  registerIntegration(gmailSmtpAdapter)
}
