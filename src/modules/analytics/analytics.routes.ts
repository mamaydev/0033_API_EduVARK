import { Router } from 'express';
import { getTopicAnalyticsHandler } from './analytics.controller';

export const analyticsRouter = Router();

analyticsRouter.get('/analytics/topics/:id', getTopicAnalyticsHandler);
