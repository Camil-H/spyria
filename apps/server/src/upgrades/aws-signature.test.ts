import { expect, test } from 'bun:test'
import { signedHeadersOf } from './aws-signature.ts'

test('requests are signed as the Signature Version 4 example of the AWS documentation', () => {
  const headers = signedHeadersOf(
    { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
    {
      method: 'GET',
      host: 'iam.amazonaws.com',
      path: '/',
      query: 'Action=ListUsers&Version=2010-05-08',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: '',
      region: 'us-east-1',
      service: 'iam',
      now: new Date('2015-08-30T12:36:00Z'),
    },
  )
  expect(headers.authorization).toBe(
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
  )
  expect(headers['x-amz-date']).toBe('20150830T123600Z')
})

test('a session token is sent and signed', () => {
  const headers = signedHeadersOf(
    { accessKeyId: 'AKID', secretAccessKey: 'secret', sessionToken: 'token' },
    {
      method: 'POST',
      host: 'ecs.eu-west-1.amazonaws.com',
      path: '/',
      headers: {},
      body: '{}',
      region: 'eu-west-1',
      service: 'ecs',
      now: new Date(),
    },
  )
  expect(headers['x-amz-security-token']).toBe('token')
  expect(headers.authorization).toContain('SignedHeaders=host;x-amz-date;x-amz-security-token')
})
