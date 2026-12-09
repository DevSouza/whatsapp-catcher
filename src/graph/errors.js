import { fbtraceId } from '../ids.js';

/** Error rendered in the Graph API format: { error: { message, type, code, error_subcode, error_data, fbtrace_id } } */
export class GraphError extends Error {
  constructor({ status = 400, code, message, type = 'OAuthException', subcode, details }) {
    super(message);
    this.status = status;
    this.code = code;
    this.type = type;
    this.subcode = subcode;
    this.details = details;
  }

  toJSON() {
    const error = { message: this.message, type: this.type, code: this.code };
    if (this.subcode) error.error_subcode = this.subcode;
    if (this.details) error.error_data = { messaging_product: 'whatsapp', details: this.details };
    error.fbtrace_id = fbtraceId();
    return { error };
  }
}

const GRAPH_DOCS = 'Please read the Graph API documentation at https://developers.facebook.com/docs/graph-api';

export const errors = {
  missingToken: () =>
    new GraphError({ status: 400, code: 104, message: 'An access token is required to request this resource.' }),

  invalidToken: () =>
    new GraphError({ status: 401, code: 190, message: 'Invalid OAuth access token - Cannot parse access token' }),

  expiredToken: (expiresAt) =>
    new GraphError({
      status: 401,
      code: 190,
      subcode: 463,
      message: `Error validating access token: Session has expired on ${new Date(expiresAt).toUTCString()}.`,
    }),

  invalidParam: (details) =>
    new GraphError({ status: 400, code: 100, message: '(#100) Invalid parameter', details }),

  requiredParam: (param) =>
    new GraphError({ status: 400, code: 100, message: `(#100) The parameter ${param} is required.` }),

  objectNotFound: (method, id) =>
    new GraphError({
      status: 400,
      code: 100,
      subcode: 33,
      type: 'GraphMethodException',
      message: `Unsupported ${method} request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions, or does not support this operation. ${GRAPH_DOCS}`,
    }),

  unknownPath: (method, path) =>
    new GraphError({
      status: 400,
      code: 100,
      message: `Unsupported ${method.toLowerCase()} request for path ${path}. ${GRAPH_DOCS}`,
    }),

  unsupportedVersion: (version, supported) =>
    new GraphError({
      status: 400,
      code: 100,
      type: 'GraphMethodException',
      message: `Unsupported API version ${version}. This simulator is configured for: ${supported.join(', ')} (setting supported_api_versions).`,
    }),

  notInAllowedList: () =>
    new GraphError({
      status: 400,
      code: 131030,
      message: '(#131030) Recipient phone number not in allowed list',
      details: 'Recipient phone number not in allowed list: Add recipient phone number to recipient list and try again.',
    }),

  verificationFailed: (v) =>
    new GraphError({
      status: 400,
      code: 2200,
      message: `(#2200) Callback verification failed with the following errors: ${
        v.status_code ? `HTTP Status Code = ${v.status_code}; ` : ''
      }${v.error ?? ''}${v.body ? `; Response Body = ${v.body.slice(0, 200)}` : ''}`,
    }),
};
