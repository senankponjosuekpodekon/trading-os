import { ArgumentsHost, HttpException, Logger } from '@nestjs/common';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { ApplicationException } from '../common/errors/application.exception';
import { ErrorCode } from '../common/errors/error-codes';

jest.mock('@sentry/node', () => ({ getClient: jest.fn(() => undefined), captureException: jest.fn() }));

describe('AllExceptionsFilter', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  const respond = (exception: unknown) => {
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const host = { switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => ({ url: '/api/signals', method: 'GET' }),
    }) } as unknown as ArgumentsHost;
    new AllExceptionsFilter().catch(exception, host);
    return response;
  };

  it.each([
    [400, ErrorCode.VALIDATION_ERROR],
    [401, ErrorCode.UNAUTHORIZED],
    [403, ErrorCode.FORBIDDEN],
    [404, ErrorCode.NOT_FOUND],
    [429, ErrorCode.RATE_LIMITED],
  ])('classifies HTTP %s without changing the status', (status, code) => {
    const response = respond(new HttpException('test', status));
    expect(response.status).toHaveBeenCalledWith(status);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: status, code }));
  });

  it('preserves domain error codes', () => {
    const response = respond(new ApplicationException(ErrorCode.AUTH_TOKEN_EXPIRED, 'expired'));
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ code: ErrorCode.AUTH_TOKEN_EXPIRED }));
  });

  it('keeps unexpected failures internal', () => {
    const response = respond(new Error('unexpected'));
    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ code: ErrorCode.INTERNAL_ERROR }));
  });
});
