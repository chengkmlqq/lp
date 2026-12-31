"use client";

import { LpToolIcon } from "@/lib/lp-tool-icons";

import {
  IdcardOutlined,
} from "@ant-design/icons";
import { ChangeEvent, FormEvent, useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, Button, Card, Checkbox, Input, Space, Typography } from "antd";

import { useAuth } from "@/components/auth-provider";
import { getJson, postJson } from "@/lib/api";
import { withBasePath } from "@/lib/base-path";
import { DESKTOP_LANDING_PATH, DESKTOP_MODE } from "@/lib/desktop";
import { useI18n } from "@/lib/i18n";
import { LangSwitcher } from "@/components/lang-switcher";
import type { MenuTreeItem } from "@/types/auth";

const LOGIN_REMEMBER_KEY = "login.remember";
const LOGIN_USER_ID_KEY = "login.user_id";
const LOGIN_PASSWORD_KEY = "login.password";

// 登录成功/会话失效重登后的落地页：固定为「线路管理」（此前会落到「用户管理」）
// 后端历史英文错误 → 中文 i18n 原文，避免中文界面直接透传英文提示
const AUTH_ERROR_ALIASES: Record<string, string> = {
  "Invalid user_id or password": "用户 ID 或密码错误",
};

const DEFAULT_LANDING_PATH = "/admin/power-lines";

function findFirstMenuPath(items: MenuTreeItem[]): string | null {
  for (const item of items) {
    if (item.path) {
      return item.path;
    }
    if (item.children.length > 0) {
      const childPath = findFirstMenuPath(item.children);
      if (childPath) {
        return childPath;
      }
    }
  }
  return null;
}

export default function LoginPage() {
  const router = useRouter();
  const { user, initializing, login, fetchWithAuth } = useAuth();
  const { t, lang, setLang } = useI18n();

  const localizeAuthError = useCallback(
    (message: string) => t(AUTH_ERROR_ALIASES[message] ?? message),
    [t],
  );

  const [userId, setUserId] = useState("");
  const [password, setPassword] = useState("");
  const [captchaCode, setCaptchaCode] = useState("");
  const [captchaId, setCaptchaId] = useState("");
  const [captchaImage, setCaptchaImage] = useState("");
  const [captchaEnabled, setCaptchaEnabled] = useState(true);
  const [smsCaptchaEnabled, setSmsCaptchaEnabled] = useState(false);
  const [phone, setPhone] = useState("");
  const [smsCode, setSmsCode] = useState("");
  const [smsSending, setSmsSending] = useState(false);
  const [smsCountdown, setSmsCountdown] = useState(0);
  const [rememberPassword, setRememberPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const refreshCaptcha = useCallback(async () => {
    try {
      const data = await getJson<{
        captcha_id: string;
        image_base64: string;
        sms_captcha_enabled: boolean;
        captcha_enabled: boolean;
      }>("/api/v1/auth/captcha", undefined, false);
      setCaptchaEnabled(data.captcha_enabled ?? true);
      setCaptchaId(data.captcha_id);
      setCaptchaImage(
        data.image_base64 ? `data:image/png;base64,${data.image_base64}` : "",
      );
      setCaptchaCode("");
      setSmsCaptchaEnabled(data.sms_captcha_enabled ?? false);
    } catch {
      setCaptchaImage("");
    }
  }, []);

  // 进入登录页时自动加载验证码
  useEffect(() => {
    if (DESKTOP_MODE) {
      return;
    }
    void refreshCaptcha();
  }, [refreshCaptcha]);

  useEffect(() => {
    if (DESKTOP_MODE) {
      router.replace(DESKTOP_LANDING_PATH);
      return;
    }
    if (!initializing && user) {
      const redirectToFirstMenu = async () => {
        try {
          const response = await fetchWithAuth("/api/v1/admin/me/menus");
          if (!response.ok) {
            router.replace(DEFAULT_LANDING_PATH);
            return;
          }

          const menuData = (await response.json()) as MenuTreeItem[];
          const firstRawPath = findFirstMenuPath(menuData);

          const targetPath = firstRawPath && firstRawPath !== "/admin/users" ? firstRawPath : DEFAULT_LANDING_PATH;
          router.replace(targetPath);
        } catch {
          router.replace(DEFAULT_LANDING_PATH);
        }
      };

      void redirectToFirstMenu();
    }
  }, [initializing, router, user, fetchWithAuth]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const remembered = window.localStorage.getItem(LOGIN_REMEMBER_KEY) === "1";
    if (!remembered) {
      return;
    }

    setRememberPassword(true);
    setUserId(window.localStorage.getItem(LOGIN_USER_ID_KEY) ?? "");
    setPassword(window.localStorage.getItem(LOGIN_PASSWORD_KEY) ?? "");
  }, []);

  const handleSendSms = async () => {
    setError("");
    if (captchaEnabled && (!captchaId || !captchaCode.trim())) {
      setError(t("请先输入图形验证码"));
      return;
    }
    if (!phone.trim()) {
      setError(t("请输入手机号"));
      return;
    }
    setSmsSending(true);
    try {
      const data = await postJson<{ interval_seconds: number }>(
        "/api/v1/auth/sms-captcha/send",
        {
          captcha_id: captchaId,
          captcha_code: captchaCode.trim(),
          phone: phone.trim(),
        },
        false,
      );
      setSmsCountdown(data.interval_seconds ?? 60);
      // 图形验证码已消费,立即刷新一张新的
      void refreshCaptcha();
    } catch (sendError) {
      const message = sendError instanceof Error ? sendError.message : t("未知错误");
      setError(localizeAuthError(message));
      void refreshCaptcha();
    } finally {
      setSmsSending(false);
    }
  };

  // 发送成功后的倒计时
  useEffect(() => {
    if (smsCountdown <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      setSmsCountdown((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [smsCountdown > 0]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setBusy(true);

    try {
      const normalizedUserId = userId.trim();
      if (captchaEnabled && (!captchaId || !captchaCode.trim())) {
        setError(t("请输入验证码"));
        return;
      }
      if (smsCaptchaEnabled && !smsCode.trim()) {
        setError(t("请输入短信验证码"));
        return;
      }
      await login(normalizedUserId, password, {
        captchaId,
        captchaCode: captchaCode.trim(),
        smsCode: smsCaptchaEnabled ? smsCode.trim() : undefined,
      });

      if (typeof window !== "undefined") {
        if (rememberPassword) {
          window.localStorage.setItem(LOGIN_REMEMBER_KEY, "1");
          window.localStorage.setItem(LOGIN_USER_ID_KEY, normalizedUserId);
          window.localStorage.setItem(LOGIN_PASSWORD_KEY, password);
        } else {
          window.localStorage.removeItem(LOGIN_REMEMBER_KEY);
          window.localStorage.removeItem(LOGIN_USER_ID_KEY);
          window.localStorage.removeItem(LOGIN_PASSWORD_KEY);
        }
      }

      setPassword("");
    } catch (submitError) {
      const message = submitError instanceof Error ? submitError.message : t("未知错误");
      setError(localizeAuthError(message));
      // 验证码一次性使用,失败后立即刷新,防止旧验证码重放
      void refreshCaptcha();
    } finally {
      setBusy(false);
    }
  };

  if (initializing) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-3xl items-center justify-center px-6 py-20">
        <Typography.Text type="secondary">{t("正在初始化会话")}...</Typography.Text>
      </main>
    );
  }

  if (user) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-3xl items-center justify-center px-6 py-20">
        <Typography.Text type="secondary">{t("正在跳转到控制台")}...</Typography.Text>
      </main>
    );
  }

  return (
    <main className="login-page">
      <section className="login-brand">
        <div className="login-brand-decor" aria-hidden="true">
          <svg
            viewBox="0 0 900 900"
            preserveAspectRatio="xMidYMid slice"
            fill="none"
            stroke="currentColor"
            focusable="false"
          >
            {/* 等高线 */}
            <g strokeWidth="1">
              <path d="M-60 640 C 120 574, 280 682, 462 640 S 772 536, 960 606" />
              <path d="M-60 682 C 130 616, 296 724, 480 680 S 790 572, 960 646" opacity="0.78" />
              <path d="M-60 726 C 140 660, 310 768, 496 722 S 806 612, 960 688" opacity="0.56" />
              <path d="M-60 300 C 150 246, 320 330, 500 288 S 800 210, 960 262" opacity="0.72" />
              <path d="M-60 344 C 160 288, 330 374, 512 330 S 810 250, 960 304" opacity="0.5" />
              <path d="M-60 132 C 170 92, 350 160, 540 124 S 820 66, 960 108" opacity="0.4" />
            </g>
            {/* 杆塔线稿 + 导线弧垂 */}
            <g strokeWidth="1.5">
              <path d="M170 780 L200 470 L236 470 L266 780" />
              <path d="M200 470 L218 432 L236 470" />
              <path d="M150 528 H286 M162 578 H274 M182 640 H254" />
              <path d="M170 780 L266 470 M266 780 L200 470" opacity="0.72" />

              <path d="M610 780 L640 470 L676 470 L706 780" />
              <path d="M640 470 L658 432 L676 470" />
              <path d="M590 528 H726 M602 578 H714 M622 640 H694" />
              <path d="M610 780 L706 470 M706 780 L640 470" opacity="0.72" />

              <path d="M218 432 Q 438 472 658 432" opacity="0.62" />
              <path d="M150 528 Q 370 598 590 528" />
              <path d="M286 528 Q 506 606 726 528" opacity="0.86" />
              <path d="M162 578 Q 368 652 602 578" opacity="0.7" />
              <path d="M274 578 Q 494 662 714 578" opacity="0.56" />
              <path d="M150 528 Q 24 566 -50 544" opacity="0.6" />
              <path d="M726 528 Q 842 574 960 546" opacity="0.6" />
            </g>
          </svg>
        </div>

        <div className="login-brand-inner">
          <div className="login-brand-head">
            <img
              src={withBasePath("/favicon.ico")}
              alt={t("高压电塔图标")}
              width={48}
              height={48}
              className="login-brand-logo"
            />
            <div>
              <p className="login-brand-name">{t("输电线路防雷评估系统")}</p>
              <p className="login-brand-sub">TRANSMISSION LINE LIGHTNING PROTECTION</p>
            </div>
          </div>

          <div className="login-brand-body">
            <p className="login-brand-tagline">{t("雷电风险评估 · 防雷改造辅助决策")}</p>
          </div>

          <p className="login-brand-foot">© 2026 {t("输电线路防雷评估系统")}</p>
        </div>
      </section>

      <section className="login-panel">
        <div className="login-panel-top">
          <LangSwitcher lang={lang} onChange={setLang} />
        </div>

        <div className="login-panel-body">
          <Card className="login-page-card-split">
            <Space direction="vertical" size={20} className="w-full">
              <div className="login-card-head">
                <img
                  src={withBasePath("/favicon.ico")}
                  alt={t("高压电塔图标")}
                  width={36}
                  height={36}
                  className="login-card-logo"
                />
                <h1 className="login-card-title">{t("登录")}</h1>
              </div>

              <form className="space-y-4" onSubmit={handleSubmit}>
                <Input
                  size="large"
                  value={userId}
                  prefix={<IdcardOutlined />}
                  placeholder={t("用户 ID")}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => setUserId(event.currentTarget.value)}
                  autoComplete="username"
                  required
                />

                <Input.Password
                  size="large"
                  value={password}
                  prefix={<LpToolIcon name="key" size={14} />}
                  placeholder={t("密码")}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => setPassword(event.currentTarget.value)}
                  autoComplete="current-password"
                  minLength={1}
                  maxLength={128}
                  required
                />

                {captchaEnabled && (
                <div className="flex items-center gap-2">
                  <Input
                    className="flex-1"
                    size="large"
                    value={captchaCode}
                    placeholder={t("验证码")}
                    onChange={(event: ChangeEvent<HTMLInputElement>) => setCaptchaCode(event.currentTarget.value)}
                    autoComplete="off"
                    maxLength={8}
                    required
                  />
                  {captchaImage ? (
                    <button
                      type="button"
                      className="h-[40px] shrink-0 cursor-pointer overflow-hidden rounded border border-gray-300"
                      onClick={() => void refreshCaptcha()}
                      title={t("点击刷新验证码")}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={captchaImage} alt={t("验证码")} className="h-full w-[120px] object-cover" />
                    </button>
                  ) : (
                    <Button
                      size="large"
                      className="shrink-0"
                      icon={<LpToolIcon name="refresh" size={14} />}
                      onClick={() => void refreshCaptcha()}
                    >
                      {t("刷新")}
                    </Button>
                  )}
                </div>
              )}

              {smsCaptchaEnabled && (
                  <div className="space-y-4 rounded border border-gray-200 bg-gray-50/50 p-3">
                    <Input
                      size="large"
                      value={phone}
                      placeholder={t("手机号")}
                      onChange={(event: ChangeEvent<HTMLInputElement>) => setPhone(event.currentTarget.value)}
                      autoComplete="tel"
                      maxLength={20}
                    />
                    <div className="flex items-center gap-2">
                      <Input
                        className="flex-1"
                        size="large"
                        value={smsCode}
                        placeholder={t("短信验证码")}
                        onChange={(event: ChangeEvent<HTMLInputElement>) => setSmsCode(event.currentTarget.value)}
                        autoComplete="off"
                        maxLength={8}
                      />
                      <Button
                        size="large"
                        className="shrink-0"
                        loading={smsSending}
                        disabled={smsCountdown > 0}
                        onClick={() => void handleSendSms()}
                      >
                        {smsCountdown > 0 ? `${smsCountdown}s` : t("获取验证码")}
                      </Button>
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between">
                  <Checkbox
                    checked={rememberPassword}
                    onChange={(event) => setRememberPassword(event.target.checked)}
                  >
                    {t("记住密码")}
                  </Checkbox>
                </div>

                <Button block size="large" type="primary" htmlType="submit" loading={busy}>
                  {t("登录")}
                </Button>
              </form>

              {error && <Alert showIcon type="error" message={error} />}
            </Space>
          </Card>
        </div>

        <footer className="login-panel-foot">© 2026 {t("输电线路防雷评估系统")}</footer>
      </section>
    </main>
  );
}
