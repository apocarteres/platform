package io.github.apocarteres.platform.auth.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;

import jakarta.servlet.Filter;
import java.util.List;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.security.autoconfigure.actuate.web.servlet.EndpointRequest;
import org.springframework.boot.test.context.runner.WebApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;

// REQ-DEPS-004, CVE-2026-59414
class TrailingSlashTest {

  private static final List<String> CLOSED = List.of("/actuator", "/actuator/env", "/actuator/env/java.home", "/actuator/beans");
  private static final int OK = 200;

  private final WebApplicationContextRunner web = new WebApplicationContextRunner()
    .withPropertyValues(
      "management.endpoints.web.exposure.include=*",
      "management.endpoint.health.probes.enabled=false",
      "spring.autoconfigure.exclude=" + String.join(",",
        "io.github.apocarteres.platform.auth.internal.AuthAutoConfiguration",
        "io.github.apocarteres.platform.persistence.internal.PersistenceAutoConfiguration",
        "io.github.apocarteres.platform.ratelimit.internal.RateLimitAutoConfiguration",
        "org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration",
        "org.springframework.boot.data.redis.autoconfigure.DataRedisAutoConfiguration"
      )
    );

  @ParameterizedTest
  @ValueSource(strings = {"env", "env/"})
  @DisplayName("Правило EndpointRequest закрывает путь с косой чертой в конце — и в запросе, и в настройке")
  void ruleOfAServiceHolds(String env) {
    web.withUserConfiguration(Guarded.class).withPropertyValues("management.endpoints.web.path-mapping.env=" + env).run(context -> {
      MockMvc mvc = mvc(context);
      for (String path : CLOSED) {
        assertThat(status(mvc, path)).as(path).isEqualTo(403);
        assertThat(status(mvc, path + "/")).as(path + "/").isEqualTo(403);
      }
    });
  }

  @ParameterizedTest
  @ValueSource(strings = {"health", "health/"})
  @DisplayName("Без своей цепочки автоматическая настройка открывает только health, с косой чертой и без неё")
  void defaultChainOpensOnlyHealth(String health) {
    web.withUserConfiguration(Plain.class).withPropertyValues("management.endpoints.web.path-mapping.health=" + health).run(context -> {
      MockMvc mvc = mvc(context);
      assertThat(status(mvc, "/actuator/health")).isEqualTo(OK);
      assertThat(status(mvc, "/actuator/health/")).isEqualTo(OK);
      for (String path : CLOSED) {
        assertThat(status(mvc, path)).as(path).isEqualTo(401);
        assertThat(status(mvc, path + "/")).as(path + "/").isEqualTo(401);
      }
    });
  }

  private static MockMvc mvc(WebApplicationContext context) {
    return MockMvcBuilders.webAppContextSetup(context).addFilters(context.getBean("springSecurityFilterChain", Filter.class)).build();
  }

  private static int status(MockMvc mvc, String path) throws Exception {
    return mvc.perform(get(path)).andReturn().getResponse().getStatus();
  }

  @Configuration
  @EnableAutoConfiguration
  static class Plain {}

  @Configuration
  @EnableAutoConfiguration
  static class Guarded {

    @Bean
    SecurityFilterChain guarded(HttpSecurity http) throws Exception {
      return http
        .authorizeHttpRequests(rules -> rules.requestMatchers(EndpointRequest.toAnyEndpoint()).hasRole("ADMIN").anyRequest().permitAll())
        .build();
    }
  }
}
