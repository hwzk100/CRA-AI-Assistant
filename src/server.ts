import express from 'express';
import * as path from 'path';
import { openGlobalDb } from './db/global';
import { getAiConfig } from './ai/sdk';
import aiConfigRoute from './routes/aiConfig';
import jobsRoute from './routes/jobs';
import previewRoute from './routes/preview';
import reconcileRoute from './routes/reconcile';
import exportRoute from './routes/exportRoute';
import extractRoute from './routes/extract';
import pagesRoute from './routes/pages';
import { DOC_TYPES } from './recognize/docTypes';

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/', (_req, res) => {
  const cfg = getAiConfig();
  const docTypes = Object.values(DOC_TYPES);
  res.render('index', {
    aiConfig: { baseUrl: cfg.baseUrl ?? '', hasKey: !!cfg.apiKey, keyMasked: cfg.apiKey ? cfg.apiKey.slice(0, 8) + '****' : '', model: cfg.model },
    docTypes,
  });
});

app.use(aiConfigRoute);
app.use(extractRoute);
app.use(pagesRoute);
app.use(jobsRoute);
app.use(previewRoute);
app.use(reconcileRoute);
app.use(exportRoute);

// 初始化全局库
openGlobalDb().close();

const PORT = 3210;
app.listen(PORT, '127.0.0.1', () => {
  console.log(`CRA-AI-Assistant 已启动: http://127.0.0.1:${PORT} （仅本机访问）`);
});
