import { Tabs } from "expo-router";
import { Text, View } from "react-native";

import {
  ActivityButton,
  PeopleButton,
  ProfileButton,
  SearchButton,
  SyncButton,
} from "@/components/HeaderButtons";
import { useTheme } from "@/theme";

/**
 * Two tabs, not three. Discover is designed (§3.5) but hidden until the
 * catalogue ships — a visible dead tab makes the app feel unfinished exactly
 * when it can least afford to.
 *
 * Agenda is home by default, and is user-selectable via `homeTab` on the
 * profile (decision 18).
 */
export default function TabsLayout() {
  const t = useTheme();

  // Per tab rather than once for both, because the search icon is the one
  // thing up here that means something different on each (decision 59).
  const headerRight = (scope: "agenda" | "calendars") => () => (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <SyncButton />
      <SearchButton scope={scope} />
      <ActivityButton />
    </View>
  );

  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: t.color.bg },
        headerTintColor: t.color.text,
        headerShadowVisible: false,
        tabBarActiveTintColor: t.color.accent,
        tabBarInactiveTintColor: t.color.textMuted,
        tabBarStyle: {
          backgroundColor: t.color.surface,
          borderTopColor: t.color.border,
        },
        sceneStyle: { backgroundColor: t.color.bg },
        headerLeft: () => (
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <ProfileButton />
            <PeopleButton />
          </View>
        ),
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: "Agenda",
          headerRight: headerRight("agenda"),
          tabBarIcon: ({ color }) => <Text style={{ color, fontSize: 18 }}>◷</Text>,
        }}
      />
      <Tabs.Screen
        name="calendars"
        options={{
          title: "Calendars",
          headerRight: headerRight("calendars"),
          tabBarIcon: ({ color }) => <Text style={{ color, fontSize: 18 }}>▦</Text>,
        }}
      />
    </Tabs>
  );
}
